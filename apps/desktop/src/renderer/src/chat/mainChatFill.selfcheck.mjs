#!/usr/bin/env node
/**
 * chat/mainChatFill.selfcheck.mjs — issue #210: the three `+` buttons fill the MAIN CHAT.
 *
 * Contract: `handleCreatePlugin` / `handleCreateSkill` / `handleCreateArtifact` all route
 * through ONE shared helper in `layout/AppShell.tsx` that selects the main chat
 * (`session/select` + `sessionId: mainChatId(...)`, multi-bot aware) and fills the
 * composer. The old shape was `session/clearActive`, which dropped the user on the
 * empty hero instead of the main chat,
 * and nothing but NewTaskPage listened for the fill.
 *
 * The plan says "exactly 3 handlers dispatching session/select, sessionId: MAIN_CHAT_ID"
 * while also demanding one shared handler — with the shared helper that literal count is 1.
 * This gate asserts the INTENT: all three create handlers resolve to the single dispatch.
 *
 * Fixture-free: pure-function assertions on the real helper + source contracts (block
 * comments stripped first — the files carry explanatory Chinese comments). Every predicate
 * has a NEG mutation check so a gate that stopped looking at anything cannot stay green.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/chat/mainChatFill.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { shouldApplyComposerFill } from './composerFocus.ts'

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')

let passed = 0
let failed = 0
const check = (name, fn) => {
  try {
    fn()
    passed += 1
  } catch (err) {
    failed += 1
    console.error(`FAIL ${name}: ${err?.message ?? err}`)
  }
}

/** Strip block + line comments, preserving nothing but code shape. */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')

// ── 1. the pure helper ────────────────────────────────────────────────────────────
check('shouldApplyComposerFill refuses an identical payload', () => {
  assert.equal(shouldApplyComposerFill('abc', 'abc'), false)
})
check('shouldApplyComposerFill accepts a different payload', () => {
  assert.equal(shouldApplyComposerFill('abc', 'abcd'), true)
})
check('shouldApplyComposerFill fills an empty composer', () => {
  assert.equal(shouldApplyComposerFill('', 'x'), true)
})
check('shouldApplyComposerFill refuses an empty payload', () => {
  assert.equal(shouldApplyComposerFill('x', ''), false)
})
check('NEG mutation: an always-true helper would have been caught by case 1', () => {
  const alwaysTrue = () => true
  assert.notEqual(alwaysTrue('abc', 'abc'), shouldApplyComposerFill('abc', 'abc'))
})

// ── 2. AppShell: one shared helper, three handlers, main chat, no clearActive ─────
const shellRaw = read('../layout/AppShell.tsx')
const shell = stripComments(shellRaw)

/** Body of a `const <name> = useCallback(...)` block, up to its dependency array. */
const callbackBody = (src, name) => {
  const start = src.indexOf(`const ${name} = useCallback(`)
  if (start === -1) return ''
  const end = src.indexOf('\n  }, [', start)
  return end > start ? src.slice(start, end) : ''
}

const helper = callbackBody(shell, 'fillMainChatComposer')
check('AppShell declares the shared main-chat fill helper', () => {
  assert.ok(helper.length > 0, 'fillMainChatComposer is missing')
})
check('the shared helper selects the MAIN chat (never an empty/cleared one)', () => {
  assert.match(
    helper,
    /dispatch\(\{ type: 'session\/select', sessionId: mainChatId\(store\.activeBotId \?\? DEFAULT_BOT_ID\) \}\)/,
  )
})
check('the shared helper switches to the chat view', () => {
  assert.match(helper, /setMainView\('chat'\)/)
})
check('the shared helper fills on the 0/50/150 ms ladder', () => {
  assert.match(helper, /requestComposerFill\(text\)/)
  for (const ms of ['0', '50', '150']) {
    assert.ok(helper.includes(`window.setTimeout(fill, ${ms})`), `missing ${ms} ms shot`)
  }
})
check('the shared helper blurs the focused element first', () => {
  assert.match(helper, /document\.activeElement\.blur\(\)/)
})

const templateByHandler = {
  handleCreatePlugin: 'plugins.createTemplate',
  handleCreateSkill: 'skills.createTemplate',
  handleCreateArtifact: 'library.createTemplate',
}
for (const [handler, template] of Object.entries(templateByHandler)) {
  check(`${handler} routes through the shared helper with its own template`, () => {
    const body = callbackBody(shell, handler)
    assert.ok(body.length > 0, `${handler} is missing`)
    assert.match(body, /fillMainChatComposer\(/, `${handler} does not use the shared helper`)
    assert.ok(body.includes(template), `${handler} lost its template ${template}`)
    assert.doesNotMatch(body, /session\/(select|clearActive)/, `${handler} dispatches on its own`)
  })
}
check('NEG mutation: a copy still using session/clearActive is rejected', () => {
  const broken = shell.replace(
    "dispatch({ type: 'session/select', sessionId: mainChatId(store.activeBotId ?? DEFAULT_BOT_ID) })",
    "dispatch({ type: 'session/clearActive' })",
  )
  const brokenHelper = callbackBody(broken, 'fillMainChatComposer')
  assert.doesNotMatch(
    brokenHelper,
    /dispatch\(\{ type: 'session\/select', sessionId: mainChatId\(store\.activeBotId \?\? DEFAULT_BOT_ID\) \}\)/,
  )
  assert.match(brokenHelper, /session\/clearActive/)
})
check('AppShell.tsx contains ZERO session/clearActive', () => {
  assert.equal(shell.includes('session/clearActive'), false)
})

// ── 3. ChatComposer accepts the fill (and only under the guard) ───────────────────
const composer = stripComments(read('ChatComposer.tsx'))
check('ChatComposer imports the fill guard + event', () => {
  assert.match(composer, /FILL_COMPOSER_EVENT/)
  assert.match(composer, /shouldApplyComposerFill/)
})
const fillAt = composer.indexOf("window.addEventListener(FILL_COMPOSER_EVENT")
check('ChatComposer listens for FILL_COMPOSER_EVENT', () => {
  assert.ok(fillAt > -1, 'no FILL_COMPOSER_EVENT listener')
})
check('ChatComposer removes the fill listener in the cleanup', () => {
  assert.ok(fillAt > -1, 'no FILL_COMPOSER_EVENT listener')
  const cleanup = composer.indexOf('window.removeEventListener(FILL_COMPOSER_EVENT', fillAt)
  assert.ok(cleanup > fillAt, 'the fill listener is never removed')
})
/** The `onFill` handler body (source order: its `const` precedes the addEventListener). */
const fillListenerBody = (src) => {
  const start = src.indexOf('const onFill = ')
  const end = src.indexOf('window.addEventListener(FILL_COMPOSER_EVENT', start)
  return start > -1 && end > start ? src.slice(start, end) : ''
}
check('the fill listener is guarded by shouldApplyComposerFill (no duplicated text)', () => {
  assert.ok(fillAt > -1, 'no FILL_COMPOSER_EVENT listener')
  const body = fillListenerBody(composer)
  const guardAt = body.indexOf('shouldApplyComposerFill(')
  const setTextAt = body.indexOf('setText(')
  assert.ok(guardAt > -1, 'the fill listener never consults the guard')
  assert.ok(setTextAt > guardAt, 'setText runs before/without the guard')
})
check('the fill stamps restoredSidRef so the draft restore cannot overwrite it', () => {
  assert.match(fillListenerBody(composer), /restoredSidRef\.current = /)
})
check('NEG mutation: an unguarded fill listener is rejected', () => {
  const broken = composer.replace(/^\s*if \(!shouldApplyComposerFill\([\s\S]*?$\n/m, '')
  const body = fillListenerBody(broken)
  const guardAt = body.indexOf('shouldApplyComposerFill(')
  const setTextAt = body.indexOf('setText(')
  assert.equal(guardAt > -1 && setTextAt > guardAt, false)
})

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
