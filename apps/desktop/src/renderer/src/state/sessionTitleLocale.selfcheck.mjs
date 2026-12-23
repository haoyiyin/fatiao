#!/usr/bin/env node
/**
 * sessionTitleLocale.selfcheck.mjs — QA-1026 §6 gate (unlocalized "New chat").
 *
 * run:  node apps/desktop/src/renderer/src/state/sessionTitleLocale.selfcheck.mjs
 *       (plain node — no tsx, no Electron, no DOM; auto-collected by
 *        apps/desktop/scripts/run-selfchecks.mjs because it sits under src/)
 *
 * WHAT WENT WRONG
 *   On a ja / ko / ru / ar / vi / es / zh-hant UI every unsent `+` row still read
 *   the English `New chat`. `makeSession()` (state/SessionContext.tsx) baked
 *   `t(loadSettings().locale, 'nav.newSession')` on the FIRST render — before the
 *   plugin locale overlays / built-in locale dictionaries were registered — so the
 *   zh/en base value was frozen into the row and the locale value could never win.
 *
 * WHAT THIS GATE LOCKS
 *   1. `makeSession()` (sliced VERBATIM out of the shipped SessionContext.tsx and
 *      type-stripped, not re-implemented) returns `title === ''` — no pending label
 *      is baked, and the retired `task.defaultTitle` wording ("新建任务"/"New Task")
 *      is nowhere near it.
 *   2. `resolveSessionTitle()` (sliced verbatim out of layout/LeftSidebar.tsx) is
 *      driven against the REAL `t()` and the REAL, ON-DISK built-in
 *      apps/desktop/src/renderer/src/i18n/locales/<code>.json files: for each built-in
 *      locale the render-time resolver must return that dictionary's own
 *      `nav.newSession` value without any overlay registration. The list comes from
 *      readdir, NOT a hardcoded 7-name array; runtime overlays still override and
 *      resetLocaleOverlays() restores the built-ins.
 *   3. A real (persisted / renamed / first-message) title always wins verbatim —
 *      the fix must not relabel history rows.
 *   4. Source wiring: LeftSidebar projects the row list through
 *      `resolveSessionTitle` (the raw `{s.title}` of the projection still renders,
 *      so the CSS ellipsis remains the only cap), and SessionContext keeps a
 *      first-user-message title path so a send still names the row.
 *
 * NEGATIVE CONTROL (run it, watch it red, restore):
 *   put the old line back into makeSession —
 *     `title: t(loadSettings().locale, 'nav.newSession'),`
 *   → assertion 1 goes red (and, with the resolver left intact, the "no baked
 *   label" invariant is the one that fires). See the lane report for the raw line.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = join(HERE, '..', '..', '..', '..') // state → src → renderer → src → desktop
const LOCALES = join(DESKTOP, 'src', 'renderer', 'src', 'i18n', 'locales')

const ctxSrc = readFileSync(join(HERE, 'SessionContext.tsx'), 'utf8').replace(/\r\n/g, '\n')
const sidebarSrc = readFileSync(join(HERE, '..', 'layout', 'LeftSidebar.tsx'), 'utf8').replace(/\r\n/g, '\n')

const { t, registerLocaleStrings, resetLocaleOverlays, listLocales, MESSAGE_KEYS } = await import(
  '../i18n/i18n.ts'
)

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL ${name}: ${(err && err.message) || err}`)
  }
}

/** Brace-match one shipped function/method out of a source file. */
function sliceBlock(src, openIdx) {
  let depth = 0
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(openIdx, i + 1)
    }
  }
  throw new Error('unbalanced block starting at ' + openIdx)
}

// ── 1. the REAL makeSession, sliced + type-stripped ──────────────────────────
function loadMakeSession() {
  const start = ctxSrc.indexOf('export const makeSession')
  assert.notEqual(start, -1, 'makeSession must still be declared in SessionContext.tsx')
  const eq = ctxSrc.indexOf('=>', start)
  assert.notEqual(eq, -1, 'makeSession must be an arrow factory')
  const open = ctxSrc.indexOf('({', eq)
  assert.notEqual(open, -1, 'makeSession must return an object literal')
  const body = sliceBlock(ctxSrc, open + 1) // the `{ … }` of the returned object
  // #249 added a third positional param (`botId`, the row's owner); the body reads it,
  // so the reconstructed factory must declare it or the slice throws ReferenceError.
  const decl =
    'const makeSession = (id, modelOverride, botId) => (' + body + ')'
  const js = stripTypeScriptTypes(decl, { mode: 'transform' })
  // The factory's only free identifiers we must supply: the uuid source and the
  // default bot id it compares against.
  return new Function('newSessionId', 'DEFAULT_BOT_ID', `${js}\nreturn makeSession`)(
    () => 'generated-id',
    'default',
  )
}
const makeSession = loadMakeSession()

check('makeSession() returns title === "" (no pending label baked at create time)', () => {
  const session = makeSession('S1')
  assert.equal(session.title, '')
  assert.equal(makeSession().title, '')
})

check('makeSession() keeps the rest of the row shape intact', () => {
  const session = makeSession('S1')
  assert.equal(session.id, 'S1')
  assert.equal(makeSession().id, 'generated-id', 'it still mints an id when none is given')
  assert.equal(typeof session.createdAt, 'number')
  assert.equal(typeof session.updatedAt, 'number')
  assert.equal(session.modelOverride, null)
  assert.deepEqual(session.permissionMode, { approvals: 'auto' })
  assert.deepEqual(session.messages, [])
  assert.deepEqual(session.artifacts, [])
  assert.deepEqual(session.draftAttachments, [])
  assert.equal(session.draftText, '')
})

check('makeSession no longer calls t() / loadSettings() (the bug was the bake itself)', () => {
  const start = ctxSrc.indexOf('export const makeSession')
  const body = sliceBlock(ctxSrc, ctxSrc.indexOf('({', ctxSrc.indexOf('=>', start)) + 1)
  assert.equal(/\bt\(/.test(body), false, 'no i18n lookup may run inside the factory')
  assert.equal(/loadSettings/.test(body), false, 'no persisted-locale read may run inside the factory')
})

check('the retired task.defaultTitle wording is not written by the row factory', () => {
  const start = ctxSrc.indexOf('export const makeSession')
  const body = sliceBlock(ctxSrc, ctxSrc.indexOf('({', ctxSrc.indexOf('=>', start)) + 1)
  assert.equal(/task\.defaultTitle/.test(body), false)
  assert.equal(body.includes('新任务'), false, 'the retired "新建任务" wording must not come back')
})

// ── 2. the REAL render-time resolver, sliced + type-stripped ─────────────────
const resolverStart = sidebarSrc.indexOf('export function resolveSessionTitle')
assert.notEqual(resolverStart, -1, 'LeftSidebar must export resolveSessionTitle()')
const resolverSrc = stripTypeScriptTypes(
  (sidebarSrc.slice(resolverStart, sidebarSrc.indexOf('{', resolverStart)) +
    sliceBlock(sidebarSrc, sidebarSrc.indexOf('{', resolverStart))).replace(/^export\s+/, ''),
  { mode: 'transform' },
)
const resolveSessionTitle = new Function('t', `${resolverSrc}\nreturn resolveSessionTitle`)(t)

check('resolveSessionTitle: an empty title falls back to the LIVE locale key', () => {
  // zh and en come from the built-in dicts (no overlay needed).
  assert.equal(resolveSessionTitle('', 'en'), 'New chat')
  assert.equal(resolveSessionTitle('', 'zh'), '新建会话')
})

check('resolveSessionTitle: a real title wins verbatim (history rows untouched)', () => {
  assert.equal(resolveSessionTitle('做个 PPT 介绍你自己', 'ja'), '做个 PPT 介绍你自己')
  assert.equal(resolveSessionTitle('My renamed chat', 'ar'), 'My renamed chat')
  // A non-empty title is never replaced by the pending label.
  for (const locale of ['zh', 'en', 'ja', 'ar']) {
    assert.notEqual(resolveSessionTitle('kept', locale), t(locale, 'nav.newSession'))
  }
})

check('resolveSessionTitle: null / undefined / non-string degrade to the pending label', () => {
  assert.equal(resolveSessionTitle(undefined, 'en'), 'New chat')
  assert.equal(resolveSessionTitle(null, 'en'), 'New chat')
  assert.equal(resolveSessionTitle(/** @type {any} */ (42), 'en'), 'New chat')
})

// ── 3. the REAL built-in locale dictionaries, read off disk (no second copy) ──
const BUILTIN_NINE = ['zh', 'en', 'zh-hant', 'ja', 'ko', 'ru', 'vi', 'ar', 'es']
const localeFiles = readdirSync(LOCALES)
  .filter((d) => d.endsWith('.json') && existsSync(join(LOCALES, d)))
  .sort()

check('at least the 7 non-zh/en built-in locale dictionaries are on disk (readdir, not a hardcoded list)', () => {
  assert.ok(localeFiles.length >= 7, `found ${localeFiles.length}: ${localeFiles.join(',')}`)
})
check('listLocales exposes all 9 built-in locales before any overlay registration', () => {
  resetLocaleOverlays()
  assert.deepEqual(listLocales(), BUILTIN_NINE)
})

const packValues = []
for (const file of localeFiles) {
  const code = file.replace(/\.json$/, '')
  const body = JSON.parse(readFileSync(join(LOCALES, file), 'utf8'))
  packValues.push({ code, file, value: body['nav.newSession'] })
}
resetLocaleOverlays()

for (const { code, file, value } of packValues) {
  check(`${file}: the built-in locale really ships nav.newSession (plan premise)`, () => {
    assert.equal(typeof value, 'string', `built-in ${file} has no ${code}.nav.newSession`)
    assert.ok(value.length > 0, 'value must not be empty')
  })
  check(`${code}: render-time resolver returns that built-in dictionary's OWN value, not "New chat"`, () => {
    const resolved = resolveSessionTitle('', code)
    assert.equal(resolved, value, `${code} resolved to ${JSON.stringify(resolved)}, expected ${JSON.stringify(value)}`)
    if (code !== 'en') assert.notEqual(resolved, 'New chat', 'the English fallback leaked through the built-in dictionary')
  })
  check(`${code}: the key is whitelisted (MESSAGE_KEYS) and t() resolves directly without overlays`, () => {
    assert.equal(MESSAGE_KEYS.has('nav.newSession'), true)
    assert.equal(t(code, 'nav.newSession'), value, 't() must read the built-in dictionary without registration')
  })
}

check('the ja value is exactly the 新規チャット the plan measured', () => {
  const ja = packValues.find((p) => p.code === 'ja')
  assert.ok(ja, 'built-in ja dictionary must exist')
  assert.equal(ja.value, '新規チャット')
  assert.equal(resolveSessionTitle('', 'ja'), '新規チャット')
})

check('runtime overlays still override built-in keys and resetLocaleOverlays restores the 9 built-ins', () => {
  resetLocaleOverlays()
  registerLocaleStrings('fr', { 'nav.newSession': 'Nouvelle discussion' })
  assert.ok(listLocales().includes('fr'), 'third-party overlay locale registered')
  assert.equal(resolveSessionTitle('', 'fr'), 'Nouvelle discussion')
  registerLocaleStrings('ja', { 'nav.newSession': 'オーバーレイ' })
  assert.equal(resolveSessionTitle('', 'ja'), 'オーバーレイ', 'runtime overlay overrides built-in ja key')
  resetLocaleOverlays()
  assert.deepEqual(listLocales(), BUILTIN_NINE)
  assert.equal(resolveSessionTitle('', 'ja'), '新規チャット', 'reset restores the built-in ja value')
  assert.equal(resolveSessionTitle('', 'fr'), 'New chat', 'removed third-party overlay falls back to en')
})

// ── 4. source wiring ────────────────────────────────────────────────────────
check('LeftSidebar projects the sidebar rows through resolveSessionTitle at render time', () => {
  // #281: groupByProject receives the projected array; each row gets title via
  // resolveSessionTitle(s.title, locale) before grouping.
  // Actual wiring: const groupedResult = groupByProject(store.sessions.map(s => ({
  //   ...s,
  //   title: resolveSessionTitle(s.title, locale),
  // })), { activeSessionId, botId, locale })
  assert.ok(
    /groupByProject\(store\.sessions\.map\(s => \(\{[^}]*\.\.\.s[^}]*title: resolveSessionTitle\(s\.title, locale\)[^}]*\}\)\)/.test(
      sidebarSrc,
    ),
    'groupByProject must receive the resolved-title projection, not raw sessions',
  )
  // Verify defaultGroup destructuring for rendering (actual wiring)
  assert.ok(/const \{ groups, defaultGroup \} = groupedResult/.test(sidebarSrc), 'must destructure defaultGroup from groupedResult')
})

check('LeftSidebar repaints when a locale overlay lands (packs register after first paint)', () => {
  assert.ok(sidebarSrc.includes('subscribeLocales(() => setLocaleTick((v) => v + 1))'), 'must subscribe')
  assert.ok(/useEffect\(\(\) => subscribeLocales\(/.test(sidebarSrc), 'subscription must be an effect')
})

check('the row element still renders the projection raw (CSS ellipsis stays the only cap)', () => {
  assert.ok(sidebarSrc.includes('className="ft-session-title"'))
  // Render calls resolveSessionTitle again for tooltip + display (actual wiring)
  assert.ok(/resolveSessionTitle\(s\.title, locale\)/.test(sidebarSrc), 'render must call resolver for each row')
  // No JS slice on the rendered value; CSS handles overflow
  assert.equal(/s\.title\.slice\(|s\.title\.substring\(|s\.title\.substr\(/.test(sidebarSrc), false, 'no string slicing on the rendered title')
})

check('SessionContext still names the row on the FIRST user message (no orphan pending label)', () => {
  const maStart = ctxSrc.indexOf("case 'message/append':")
  const maEnd = ctxSrc.indexOf("case 'message/update':", maStart)
  assert.ok(maStart > 0 && maEnd > maStart)
  const block = ctxSrc.slice(maStart, maEnd)
  assert.ok(block.includes('sessionTitleFromMessage(m.content)'), 'the first user message must title the row')
  assert.ok(block.includes("s.title === ''"), 'only an untitled (pending) row is named')
  assert.ok(block.includes('m.role === \'user\''), 'only a user message titles the row')
})

check('the first-send title keeps the shared 60-char shape (row === index)', () => {
  const fromMsgStart = ctxSrc.indexOf('export function sessionTitleFromMessage')
  assert.notEqual(fromMsgStart, -1, 'sessionTitleFromMessage must be exported')
  const fnSrc = stripTypeScriptTypes(
    (ctxSrc.slice(fromMsgStart, ctxSrc.indexOf('{', fromMsgStart)) +
      sliceBlock(ctxSrc, ctxSrc.indexOf('{', fromMsgStart))).replace(/^export\s+/, ''),
    { mode: 'transform' },
  )
  const sessionTitleFromMessage = new Function('MAX_SESSION_ROW_TITLE', `${fnSrc}\nreturn sessionTitleFromMessage`)(60)
  assert.equal(ctxSrc.includes('export const MAX_SESSION_ROW_TITLE = 60'), true, 'cap must be the shared 60')
  assert.equal(sessionTitleFromMessage('  hello   world  '), 'hello world')
  assert.equal(sessionTitleFromMessage('x'.repeat(80)).length, 60)
  assert.equal(sessionTitleFromMessage(''), '')
  assert.equal(sessionTitleFromMessage(undefined), '')
})

resetLocaleOverlays()

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
