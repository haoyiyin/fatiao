#!/usr/bin/env node
/**
 * sessionRename selfcheck (W1-A) — plain node, NO React runtime.
 * Run (CWD apps/desktop): node src/renderer/src/layout/sessionRename.selfcheck.mjs
 *
 * Imports the REAL `./sessionRename.ts` (pure TS, no react/electron) via the
 * typeless-ESM resolve hook, so a behaviour mutation in the shipped module
 * itself goes red — not just a text-level wiring drift. Wiring asserts on
 * LeftSidebar.tsx / i18n.ts stay source-text based (those files need React).
 * Blur COMMITS (Escape cancels) — the wiring assert pins that choice.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { MAX_RENAME_TITLE, acceptRenameTitle, buildTitleUiEventPayload } = await import(
  './sessionRename.ts'
)

let failed = 0
function check(name, cond, extra) {
  if (cond) {
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`)
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const sidebar = readFileSync(join(here, 'LeftSidebar.tsx'), 'utf8')
const i18n = readFileSync(join(here, '..', 'i18n', 'i18n.ts'), 'utf8')

// ── 1. accept/trim rejects empty and whitespace-only ──
check(
  'accept/trim rejects empty and whitespace-only',
  acceptRenameTitle('') === null &&
    acceptRenameTitle('   ') === null &&
    acceptRenameTitle('\t \n ') === null,
)
check('accept/trim trims a valid title', acceptRenameTitle('  重命名后的会话  ') === '重命名后的会话')

// ── 2. cap at 60 (same bound the session-meta projection path uses, SessionContext.tsx:1219) ──
check('cap constant is 60', MAX_RENAME_TITLE === 60, String(MAX_RENAME_TITLE))
const t59 = 'a'.repeat(59)
const t60 = 'b'.repeat(60)
const t70 = 'c'.repeat(70)
check(
  'cap at 60',
  acceptRenameTitle(t59).length === 59 &&
    acceptRenameTitle(t60).length === 60 &&
    acceptRenameTitle(t70).length === 60 &&
    acceptRenameTitle(t70) === 'c'.repeat(60),
  JSON.stringify({ l59: acceptRenameTitle(t59).length, l60: acceptRenameTitle(t60).length, l70: acceptRenameTitle(t70).length }),
)
check('cap counts characters after trim, not before', acceptRenameTitle('   ' + t70) === 'c'.repeat(60))

// ── 3. payload builder ──
const payload = buildTitleUiEventPayload('sess-abc', 'My renamed chat')
check(
  'payload builder yields {sessionId, kind:"title", id:sessionId, patch:{title}}',
  payload.sessionId === 'sess-abc' &&
    payload.kind === 'title' &&
    payload.id === 'sess-abc' &&
    payload.patch.title === 'My renamed chat' &&
    JSON.stringify(Object.keys(payload).sort()) === JSON.stringify(['id', 'kind', 'patch', 'sessionId']),
  JSON.stringify(payload),
)

// ── 4. source-level wiring of LeftSidebar.tsx (the mutation-proof assert) ──
check(
  'LeftSidebar wiring: rename commit dispatches session/rename AND persists sessionAppendUiEvent title event',
  sidebar.includes("dispatch({ type: 'session/rename', sessionId, title })") &&
    sidebar.includes('.sessionAppendUiEvent(buildTitleUiEventPayload(sessionId, title))'),
)
check(
  'LeftSidebar wiring: helpers are imported from ./sessionRename (single source, not inlined)',
  sidebar.includes("import { acceptRenameTitle, buildTitleUiEventPayload } from './sessionRename'") &&
    !sidebar.includes('export function acceptRenameTitle'),
)
check(
  'LeftSidebar wiring: commit normalizes via the imported helper (trim + cap live in sessionRename.ts)',
  sidebar.includes('acceptRenameTitle(raw)'),
)
check(
  'LeftSidebar wiring: dblclick starts rename with the LOCALIZED title, Enter commits, Escape cancels, blur commits',
  sidebar.includes('onDoubleClick') &&
    // The dblclick seeds the draft from the localized resolver (NOT raw `s.title`):
    // otherwise an untitled session showed its placeholder/i18n default as editable text.
    sidebar.includes('onDoubleClick={() => startRename(s.id, resolveSessionTitle(s.title, locale))}') &&
    !sidebar.includes('startRename(s.id, s.title)') &&
    sidebar.includes('onPressEnter') &&
    sidebar.includes("if (e.key === 'Escape')") &&
    sidebar.includes('onBlur={() => commitRename(s.id, renameDraft)}'),
)
check(
  'LeftSidebar wiring: delete Popconfirm behaviour untouched',
  sidebar.includes('<Popconfirm') && sidebar.includes('onConfirm={() => void handleDeleteSession(s.id)}'),
)
// Real-machine regression pin (2026-10-12): the dblclick's own clicks start
// ChatComposer's focus RETRY LOOP (scheduleComposerFocus); it kept ticking and
// stole the caret ~8ms after the rename Input mounted → onBlur → silent instant
// cancel (frame trace: focus in 199ms, steal 207ms, close 222ms). Per-dispatch
// guards cannot stop an already-running loop, so the central suppression gate
// in ../chat/composerFocus.ts is consulted by (a) requestComposerFocus, (b) the
// retry loop's tick, and (c) LeftSidebar must arm/disarm it around the rename.
// (Pure-helper tests can't see this — only real-machine CDP frame trace did.)
const composerFocusSrc = readFileSync(join(here, '..', 'chat', 'composerFocus.ts'), 'utf8')
check(
  'composerFocus supplies the central suppression gate',
  composerFocusSrc.includes('export function setComposerFocusSuppressed') &&
    composerFocusSrc.includes('export function isComposerFocusSuppressed') &&
    // requestComposerFocus must consult the gate sync AND in its rAF dispatch
    /export function requestComposerFocus\(\)[\s\S]{0,300}if \(suppressed\) return[\s\S]{0,300}requestAnimationFrame[\s\S]{0,120}suppressed/.test(composerFocusSrc) &&
    // the retry loop's tick must bail while suppressed
    /const tick = \(\) => \{[\s\S]{0,200}if \(suppressed\) return/.test(composerFocusSrc),
)
check(
  'LeftSidebar arms/disarms the composer-focus suppression around the rename',
  sidebar.includes('setComposerFocusSuppressed') &&
    // imported from the composerFocus module (single source, not re-implemented)
    sidebar.includes("setComposerFocusSuppressed } from '../chat/composerFocus'") &&
    // arm in startRename, disarm in BOTH cancel and commit
    /startRename[\s\S]{0,700}setComposerFocusSuppressed\(true\)/.test(sidebar) &&
    (sidebar.match(/setComposerFocusSuppressed\(false\)/g) || []).length >= 2,
)

// ── 5. i18n key wired exactly once per dictionary (W1-A adds ONLY nav.session.rename) ──
check(
  'i18n: nav.session.rename in Key union + zh(重命名) + en(Rename)',
  i18n.includes("| 'nav.session.rename'") &&
    i18n.includes("'nav.session.rename': '重命名'") &&
    i18n.includes("'nav.session.rename': 'Rename'"),
)

// ── 6. live-vs-persist split (QA15 R5) ──
// Verdict: the direct-IPC probe in the QA lane is a HARNESS ARTIFACT. The
// sidebar title comes from the renderer reducer; `session:appendUiEvent` only
// appends to ui-events.jsonl (reload projection) and never notifies the
// renderer, so calling it alone cannot change any visible title. The UI's own
// handler is the live path: dispatch FIRST (store → sidebar), persist after.
const commitStart = sidebar.indexOf('const commitRename = ')
const commitBody = commitStart === -1 ? '' : sidebar.slice(commitStart, commitStart + 1200)
const iDispatch = commitBody.indexOf("dispatch({ type: 'session/rename', sessionId, title })")
const iAppend = commitBody.indexOf('.sessionAppendUiEvent(buildTitleUiEventPayload(sessionId, title))')
check(
  'rename commit: live reducer dispatch happens (and before the persistence append)',
  iDispatch !== -1 && iAppend !== -1 && iDispatch < iAppend,
  JSON.stringify({ iDispatch, iAppend }),
)

const sessionIpc = readFileSync(join(here, '..', '..', '..', 'main', 'sessionIpc.ts'), 'utf8')
const handlerStart = sessionIpc.indexOf("ipcMain.handle('session:appendUiEvent'")
const handlerEnd = sessionIpc.indexOf('ipcMain.handle(', handlerStart + 10)
const appendHandler = handlerStart === -1 ? '' : sessionIpc.slice(handlerStart, handlerEnd === -1 ? undefined : handlerEnd)
check(
  'session:appendUiEvent is durable-log only — no renderer broadcast (direct IPC cannot rename the sidebar live)',
  appendHandler.length > 0 &&
    !appendHandler.includes('broadcastSessionChanged') &&
    !appendHandler.includes('webContents.send'),
)

const sessionTitleSrc = readFileSync(join(here, '..', '..', '..', 'main', 'session', 'sessionTitle.ts'), 'utf8')
// strip comments first: the file's doc header quotes the same call, so a raw
// regex would stay green after the real call was downgraded (mutation-tested).
const sessionTitleCode = sessionTitleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
check(
  'host setSessionTitle service is the LIVE variant: broadcasts session:changed with { title }',
  /broadcastSessionChanged\(sessionId, false, \{ title \}\)/.test(sessionTitleCode),
)
const ctxSrc = readFileSync(join(here, '..', 'state', 'SessionContext.tsx'), 'utf8')
const subStart = ctxSrc.indexOf('onSessionsChanged')
const titleUse = subStart === -1 ? -1 : ctxSrc.indexOf('p.title', subStart)
const renameUse = subStart === -1 ? -1 : ctxSrc.indexOf("type: 'session/rename'", subStart)
check(
  'renderer applies a broadcast title through the same session/rename reducer action',
  subStart !== -1 && titleUse !== -1 && renameUse !== -1 && renameUse - titleUse < 400,
  JSON.stringify({ subStart, titleUse, renameUse }),
)

// ── 7. rename must PERSIST to sessions/index.json, not just the ui-event log (QA15 mac A3-1) ──
// Real-machine repro: double-click → type → Enter updated the sidebar and wrote
// a `k:'title'` line to ui-events.jsonl, but `sessions/index.json` kept the
// first-message title, so the next boot's adopt path put the old name back.
// `session:appendUiEvent` is a durable LOG, not the index; only
// `setSessionTitle()` writes the row that survives a reload.
const iPersist = commitBody.indexOf('.sessionSetTitle({ sessionId, title })')
check(
  'rename commit: persists the index row via sessionSetTitle (ui-event alone does not survive reload)',
  iPersist !== -1,
  JSON.stringify({ iPersist, commitBodyLen: commitBody.length }),
)
check(
  'rename commit: index persist is issued alongside the ui-event append (both, not either)',
  iDispatch !== -1 && iAppend !== -1 && iPersist !== -1,
  JSON.stringify({ iDispatch, iAppend, iPersist }),
)
check(
  'rename commit: a rejected persist is surfaced, not swallowed silently',
  /sessionSetTitle[\s\S]{0,400}console\.warn\('\[rename\] title not persisted'/.test(commitBody),
)

const setTitleStart = sessionIpc.indexOf("ipcMain.handle('session:setTitle'")
const setTitleEnd = sessionIpc.indexOf('ipcMain.handle(', setTitleStart + 10)
const setTitleHandler =
  setTitleStart === -1 ? '' : sessionIpc.slice(setTitleStart, setTitleEnd === -1 ? undefined : setTitleEnd)
check(
  'main: session:setTitle handler exists and calls store setSessionTitle',
  setTitleHandler.length > 0 && /setSessionTitle\(parsed\.data\.sessionId, parsed\.data\.title\)/.test(setTitleHandler),
)
check(
  'main: session:setTitle is sender-guarded like its siblings',
  setTitleHandler.includes('isTrustedSender('),
)
check(
  'main: session:setTitle validates the payload (no unbounded title into the index)',
  /title: z\.string\(\)\.min\(1\)\.max\(200\)/.test(setTitleHandler),
)

const preloadSrc = readFileSync(join(here, '..', '..', '..', 'preload', 'index.ts'), 'utf8')
check(
  'preload: sessionSetTitle is exposed to the renderer',
  /sessionSetTitle:[\s\S]{0,120}ipcRenderer\.invoke\('session:setTitle'/.test(preloadSrc),
)
const envSrc = readFileSync(join(here, '..', 'env.d.ts'), 'utf8')
check(
  'renderer types: window.api.sessionSetTitle is declared',
  /sessionSetTitle: \(payload: \{ sessionId: string; title: string \}\) => Promise<unknown>/.test(envSrc),
)

console.log(failed === 0 ? 'OK  sessionRename.selfcheck: all assertions passed' : `ERR  sessionRename.selfcheck: ${failed} assertion(s) failed`)
process.exit(failed === 0 ? 0 : 1)
