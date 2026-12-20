#!/usr/bin/env node
/**
 * composerSelection.selfcheck — QA-1026 §1 (Lane A).
 * Run from the repo root: node --import tsx apps/desktop/src/renderer/src/chat/composerSelection.selfcheck.mjs
 *
 * Guards the composer focus-lock / select-all-delete contract measured on the box:
 *   – `window.dispatchEvent(new Event('fatiao:focus-composer'))` while the composer
 *     holds a full-document selection collapsed it (getSelection() "hello world
 *     again" → "" at +120 ms), because KbChipInput.focusRoot() unconditionally ran
 *     placeCaretEnd(); one Backspace then deleted one character.
 *   – The focus request is not one-shot (requestComposerFocus dispatches sync+rAF,
 *     focusComposerSoon adds 0/50/150 ms timers, scheduleComposerFocus retries
 *     30×50 ms), so ANY focus tick landing between Ctrl+A and Delete broke it.
 *   – KbChipInput's build effect compared getKbIds(root) against the `kbIds` PROP
 *     (ChatComposer passes none ⇒ always []), so every parent re-render rebuilt the
 *     DOM, dropped DOM-only chips and re-ran placeCaretEnd().
 *
 * The focus-decision helpers now live in the pure module `./composerFocus.ts`, so the
 * interesting half of this gate imports the REAL shipped functions (no DOM, no
 * React): a behaviour mutation in the module itself goes red. The remaining half is
 * source-level wiring on KbChipInput.tsx (which needs React/jsdom to run).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  COMPOSER_DEFERRED_FOCUS_MIN_MS,
  COMPOSER_DEFERRED_FOCUS_WINDOW_MS,
  COMPOSER_FOCUS_REQUEST_TTL_MS,
  __resetComposerGestureForTest,
  clearComposerFocusRequest,
  composerChipsSatisfied,
  composerFocusRequestedRecently,
  composerHoldsLiveSelection,
  composerKeyIntent,
  ensureComposerGestureListener,
  noteComposerPointerDown,
  requestComposerFocus,
  scheduleComposerFocus,
  shouldKeepComposerRange,
} from './composerFocus.ts'

const dir = dirname(fileURLToPath(import.meta.url))
const chipSrc = readFileSync(join(dir, 'KbChipInput.tsx'), 'utf8')
const focusSrc = readFileSync(join(dir, 'composerFocus.ts'), 'utf8')
const composerSrc = readFileSync(join(dir, 'ChatComposer.tsx'), 'utf8')
const heroSrc = readFileSync(join(dir, 'NewTaskPage.tsx'), 'utf8')

let failed = 0
let passed = 0
function check(name, fn) {
  try {
    if (typeof fn === 'function') fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.log(`FAIL  ${name} — ${e && e.message ? e.message : e}`)
  }
}
function eq(actual, expected, what) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
function ok(cond, what) {
  if (!cond) throw new Error(what)
}

/** Body of a named function/callback in a source file (best-effort, brace-balanced). */
function fnBody(src, needle) {
  const at = src.indexOf(needle)
  if (at === -1) return ''
  let i = src.indexOf('{', at)
  if (i === -1) return ''
  let depth = 0
  for (let j = i; j < src.length; j++) {
    const c = src[j]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return src.slice(i, j + 1)
    }
  }
  return src.slice(i)
}

/** Slice from `startMarker` up to (excluding) `endMarker` — for blocks without braces. */
function sliceBetween(src, startMarker, endMarker) {
  const at = src.indexOf(startMarker)
  if (at === -1) return ''
  const end = src.indexOf(endMarker, at + startMarker.length)
  return src.slice(at, end === -1 ? undefined : end)
}

// ── fixtures ─────────────────────────────────────────────────────────────────────
const rangeOf = (node) => ({ commonAncestorContainer: node })
const selOf = (node, collapsed) => ({ rangeCount: 1, isCollapsed: collapsed, getRangeAt: () => rangeOf(node) })
const rootOf = (...inside) => ({ contains: (n) => inside.includes(n) })

const INSIDE = { name: 'inside-text' }
const OUTSIDE = { name: 'outside-text' }
const ROOT = rootOf(INSIDE)
const OTHER_ACTIVE = { name: 'some-other-element' }

// Build a fake DOM node chain: text node → contenteditable div → body.
function editableChain(opts = {}) {
  const body = { nodeType: 1, parentNode: null, isConnected: true, closest: () => null }
  const el = {
    nodeType: 1,
    parentNode: body,
    isConnected: opts.detached !== true,
    // Real DOM: closest() resolves on detached nodes too — only isConnected tells
    // you whether the editable is still on screen.
    closest: (s) => (s.includes('contenteditable') ? el : null),
  }
  const text = { nodeType: 3, parentNode: el }
  return { text, el, body }
}

// ════════════════════════════════════════════════════════════════════════════════
// (a) focusRoot must guard on an existing selection BEFORE placeCaretEnd
// ════════════════════════════════════════════════════════════════════════════════

check('(a/unit) a non-collapsed selection inside the root is KEPT (never collapsed)', () => {
  eq(shouldKeepComposerRange(ROOT, selOf(INSIDE, false), OTHER_ACTIVE), true, 'non-collapsed inside')
})
check('(a/unit) a collapsed caret the composer already owns is KEPT (timer must not move it)', () => {
  eq(shouldKeepComposerRange(ROOT, selOf(INSIDE, true), ROOT), true, 'collapsed inside + root focused')
})
check('(a/unit) placeCaretEnd is still used for no selection / collapsed elsewhere / outside root', () => {
  eq(shouldKeepComposerRange(ROOT, null, ROOT), false, 'no selection')
  eq(shouldKeepComposerRange(ROOT, { rangeCount: 0, isCollapsed: true, getRangeAt: () => rangeOf(INSIDE) }, ROOT), false, 'zero ranges')
  eq(shouldKeepComposerRange(ROOT, selOf(INSIDE, true), OTHER_ACTIVE), false, 'collapsed but the composer is not focused')
  eq(shouldKeepComposerRange(ROOT, selOf(OUTSIDE, false), OTHER_ACTIVE), false, 'selection outside the root')
  eq(shouldKeepComposerRange(null, selOf(INSIDE, false), ROOT), false, 'no root')
})
check('(a/unit) composerHoldsLiveSelection detects a live editable selection only', () => {
  const { text, el, body } = editableChain()
  const win = (node, collapsed) => ({
    getSelection: () => ({ rangeCount: 1, isCollapsed: collapsed, getRangeAt: () => rangeOf(node) }),
  })
  eq(composerHoldsLiveSelection(win(text, false)), true, 'text node inside contenteditable')
  eq(composerHoldsLiveSelection(win(el, false)), true, 'the contenteditable element itself')
  eq(composerHoldsLiveSelection(win(text, true)), false, 'collapsed caret is not a selection')
  eq(composerHoldsLiveSelection(win(body, false)), false, 'selection outside any editable')
  eq(composerHoldsLiveSelection({ getSelection: () => null }), false, 'no selection object')
  // A selection left behind in a composer that just UNMOUNTED (session switch /
  // key={activeSessionId} remount) must not block focusing the new composer.
  const { text: staleText } = editableChain({ detached: true })
  eq(
    composerHoldsLiveSelection({
      getSelection: () => ({ rangeCount: 1, isCollapsed: false, getRangeAt: () => rangeOf(staleText) }),
    }),
    false,
    'detached (unmounted) editable does not count as a live selection',
  )
})
check('(a/src) focusRoot consults shouldKeepComposerRange and only then skips placeCaretEnd', () => {
  const body = fnBody(chipSrc, 'const focusRoot = useCallback')
  ok(body.length > 0, 'focusRoot body found in KbChipInput.tsx')
  ok(body.includes('shouldKeepComposerRange('), 'focusRoot calls shouldKeepComposerRange')
  const guardAt = body.indexOf('shouldKeepComposerRange(')
  const caretAt = body.indexOf('placeCaretEnd(root)')
  ok(caretAt > guardAt, `placeCaretEnd must come AFTER the guard (guard@${guardAt}, caret@${caretAt})`)
  ok(
    /focus\(\{\s*preventScroll:\s*true\s*\}\)/.test(body.slice(guardAt, caretAt)),
    'the guarded branch focuses WITHOUT touching the range (root.focus({preventScroll:true}))',
  )
  ok(body.includes('savedRangeRef.current = sel.getRangeAt(0).cloneRange()'), 'the guarded branch re-saves the kept range')
})

// ════════════════════════════════════════════════════════════════════════════════
// (b) build effect: DOM-vs-DOM-derived truth, NOT the (always empty) kbIds prop
// ════════════════════════════════════════════════════════════════════════════════

check('(b/unit) composerChipsSatisfied: DOM-derived truth accepts DOM-only chips', () => {
  eq(composerChipsSatisfied([], ['kb-live'], [], ['att-live']), true, 'no requested chips ⇒ already satisfied (the reported bug)')
  eq(composerChipsSatisfied(['kb-a'], ['kb-a', 'kb-user'], [], ['a1']), true, 'requested chip already mounted, extra DOM chips are fine')
  eq(composerChipsSatisfied(['kb-a', 'kb-b'], ['kb-a'], [], []), false, 'a requested chip is genuinely missing')
  eq(composerChipsSatisfied([], [], ['att-a'], []), false, 'a requested attachment is genuinely missing')
  eq(composerChipsSatisfied([], [], ['att-a'], ['att-a']), true, 'requested attachment mounted')
})
check('(b/src) the build effect asks DOM-derived truth, not `arraysEqual(domIds, kbIds-prop)`', () => {
  const body = sliceBetween(
    chipSrc,
    'const effKbIds = showKbChips ? kbIds : []',
    '}, [kbIds, showKbChips, rebuildDom, rebuildFromSegments, initialSegments])',
  )
  ok(body.length > 0, 'build effect body found (effKbIds)')
  ok(body.includes('composerChipsSatisfied('), 'the build effect calls composerChipsSatisfied')
  ok(!/arraysEqual\(\s*domIds\s*,\s*effKbIds\s*\)/.test(body), 'must NOT compare domIds against the effKbIds PROP')
  ok(body.includes('getKbIds(root)'), 'DOM ids are read from the DOM (getKbIds(root))')
  ok(body.includes('getAttachments(root)'), 'DOM attachments are read from the DOM')
  ok(/composerChipsSatisfied\(\s*effKbIds\s*,\s*domIds/.test(body), 'both sides of the comparison are DOM-derived')
})
check('(b/src) an unavoidable rebuild restores the live selection around it', () => {
  ok(chipSrc.includes('function selectionCharRange('), 'selectionCharRange helper exists')
  ok(chipSrc.includes('function restoreCharRange('), 'restoreCharRange helper exists')
  const body = sliceBetween(
    chipSrc,
    'const effKbIds = showKbChips ? kbIds : []',
    '}, [kbIds, showKbChips, rebuildDom, rebuildFromSegments, initialSegments])',
  )
  ok(body.includes('const keepRange = selectionCharRange(root)'), 'the rebuild path snapshots the live selection')
  const restoreGuard = body.match(/if \(([^)]*)\)\s*restoreCharRange\(root, keepRange\)/)
  ok(restoreGuard !== null, 'restoreCharRange(root, keepRange) is called after the rebuild')
  eq(restoreGuard[1].trim(), 'keepRange', 'the restore runs unconditionally when a range was captured (guard is the range itself)')
  const snapAt = body.indexOf('selectionCharRange(root)')
  const rebuildAt = body.lastIndexOf('rebuildDom(root, effKbIds, text, domAttachments, curMentions)')
  ok(snapAt > -1 && rebuildAt > -1, 'both the selection snapshot and rebuildDom call are present')
  ok(snapAt < rebuildAt, 'the snapshot happens BEFORE the DOM is rebuilt')
})

// ════════════════════════════════════════════════════════════════════════════════
// (c) scheduleComposerFocus must not run a tick while a live selection exists
// ════════════════════════════════════════════════════════════════════════════════

check('(c/unit) scheduleComposerFocus never calls focus() while a live selection exists', () => {
  const { text } = editableChain()
  const live = { rangeCount: 1, isCollapsed: false, getRangeAt: () => rangeOf(text) }
  const originalWindow = globalThis.window
  const timers = []
  globalThis.window = {
    getSelection: () => live,
    setTimeout: (fn) => {
      timers.push(fn)
      return timers.length
    },
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => {
      fn()
      return 0
    },
    cancelAnimationFrame: () => {},
    dispatchEvent: () => {},
  }
  try {
    let calls = 0
    const stop = scheduleComposerFocus(() => {
      calls++
      return true
    })
    stop()
    eq(calls, 0, 'focus() invocations while the user holds a selection')
    eq(timers.length, 0, 'retry timers armed while the user holds a selection')
  } finally {
    globalThis.window = originalWindow
  }
})
check('(c/unit) scheduleComposerFocus still focuses normally when there is no selection', () => {
  const originalWindow = globalThis.window
  globalThis.window = {
    getSelection: () => null,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    dispatchEvent: () => {},
  }
  try {
    let calls = 0
    const stop = scheduleComposerFocus(() => {
      calls++
      return true
    })
    stop()
    eq(calls, 1, 'one focus() attempt with no selection')
  } finally {
    globalThis.window = originalWindow
  }
})
check('(c/src) the retry tick consults composerHoldsLiveSelection and the suppression gate survives', () => {
  const body = fnBody(focusSrc, 'const tick = () =>')
  ok(body.length > 0, 'tick body found in composerFocus.ts')
  ok(body.includes('if (suppressed) return'), 'the rename suppression gate is still consulted (W1-A)')
  ok(body.includes('composerHoldsLiveSelection()'), 'the tick bails on a live selection')
  ok(
    body.indexOf('composerHoldsLiveSelection()') < body.indexOf('if (focus()) return'),
    'the selection check runs BEFORE focus() can move the caret',
  )
  ok(!/addEventListener\(\s*['"]focus['"]/.test(focusSrc), 'no permanent window focus listener (ponytail — must stay dropped)')
})

// ════════════════════════════════════════════════════════════════════════════════
// (d) onKeyDown must not swallow Ctrl/Cmd+A or Delete/Backspace
// ════════════════════════════════════════════════════════════════════════════════

check('(d/unit) select-all and delete keys are left to the browser (native edit command)', () => {
  eq(composerKeyIntent({ key: 'a', ctrlKey: true }), 'native', 'Ctrl+A')
  eq(composerKeyIntent({ key: 'a', metaKey: true }), 'native', 'Cmd+A')
  eq(composerKeyIntent({ key: 'A', ctrlKey: true, shiftKey: true }), 'native', 'Ctrl+Shift+A')
  eq(composerKeyIntent({ key: 'Backspace' }), 'native', 'Backspace (full selection deleted in ONE event)')
  eq(composerKeyIntent({ key: 'Delete' }), 'native', 'Delete (full selection deleted in ONE event)')
  eq(composerKeyIntent({ key: 'Backspace', metaKey: true }), 'native', 'Cmd+Backspace')
  eq(composerKeyIntent({ key: 'Enter' }), 'submit', 'Enter submits')
  eq(composerKeyIntent({ key: 'Enter', ctrlKey: true }), 'submit', 'Ctrl+Enter keeps its historical submit chord')
  eq(composerKeyIntent({ key: 'Enter', shiftKey: true }), 'native', 'Shift+Enter is a newline (native)')
  eq(composerKeyIntent({ key: 'Escape' }), 'escape', 'Escape is ours')
})
check('(d/src) handleKeyDown preventDefaults only the submit branch', () => {
  const body = fnBody(chipSrc, 'const handleKeyDown = useCallback')
  ok(body.length > 0, 'handleKeyDown body found')
  ok(body.includes('composerKeyIntent(e)'), 'the key intent comes from the pure helper')
  const preventDefaults = body.match(/preventDefault\(\)/g) || []
  eq(preventDefaults.length, 1, 'exactly one preventDefault site')
  const pd = body.indexOf('preventDefault()')
  const submit = body.indexOf("intent === 'submit'")
  const onKeyDownEnd = body.indexOf('onSubmitKeyRef.current')
  ok(submit !== -1 && submit < pd && pd < onKeyDownEnd, 'the single preventDefault lives in the submit branch')
  ok(
    !/e\.key === '(Backspace|Delete|a|A)'/.test(body),
    'no key-name branch for Backspace/Delete/A (they must stay native)',
  )
  ok(!/if \(e\.key === 'Enter' && !e\.shiftKey\)/.test(body), 'the raw Enter branch was replaced by the intent helper')
})

// ════════════════════════════════════════════════════════════════════════════════
// (e) focus only from an explicit user gesture — no auto-focus on render
// ════════════════════════════════════════════════════════════════════════════════

check('(e/unit) a focus request is stamped once, consumed by the next mount, and expires', () => {
  clearComposerFocusRequest()
  eq(composerFocusRequestedRecently(), false, 'no request pending after clear')
  const originalWindow = globalThis.window
  globalThis.window = {
    dispatchEvent: () => {},
    requestAnimationFrame: () => 0,
  }
  try {
    requestComposerFocus()
  } finally {
    globalThis.window = originalWindow
  }
  eq(composerFocusRequestedRecently(), true, 'an explicit gesture stamps a pending request')
  eq(
    composerFocusRequestedRecently(Date.now() + COMPOSER_FOCUS_REQUEST_TTL_MS + 1),
    false,
    'a stale stamp (older than the TTL) is not replayed by a later mount',
  )
  clearComposerFocusRequest()
  eq(composerFocusRequestedRecently(), false, 'consumption clears the stamp (one-shot)')
})
check('(e/src) ChatComposer arms the retry loop only for a stamped/explicit request', () => {
  const body = sliceBetween(
    composerSrc,
    'if (!store.activeSessionId) return\n    // QA-1026 §1',
    '}, [store.activeSessionId, focusChipInput])',
  )
  ok(body.length > 0, 'composer focus effect found')
  ok(
    /if \(composerFocusRequestedRecently\(\)\) \{\s*clearComposerFocusRequest\(\)\s*arm\(\)\s*\}/.test(body),
    'mount-time arming is gated on an explicit request stamp, consumed once',
  )
  ok(
    /arm\(\)\s*\n\s*window\.addEventListener\(/.test(body) === false,
    'the mount gate is not bypassed by an unconditional arm() call',
  )
  ok(
    !/^\s*let stop = scheduleComposerFocus\(focusChipInput\)/m.test(body),
    'no unconditional scheduleComposerFocus on mount',
  )
  ok(body.includes("addEventListener(FOCUS_COMPOSER_EVENT, arm)"), 'explicit event still arms it')
})
check('(e/src) NewTaskPage arms the retry loop only from the explicit fill gesture', () => {
  const body = fnBody(heroSrc, 'const onFill = (e: Event) =>')
  ok(body.length > 0, 'onFill handler found')
  ok(body.includes('scheduleComposerFocus(focusChipInput)'), 'the fill gesture arms the loop')
  ok(
    !/^\s*scheduleComposerFocus\(/m.test(heroSrc),
    'the hero page never arms the loop outside the fill handler',
  )
})

// ════════════════════════════════════════════════════════════════════════════════
// (f) pointer-gesture epoch — a deferred request / retry tick must not steal focus
//     after the user pointed somewhere else (「焦点偶发锁死在输入框」)
// ════════════════════════════════════════════════════════════════════════════════

/** A pointer target that resolves to NO editable and NO `.ft-composer` ancestor. */
function outsideTarget() {
  return { nodeType: 1, parentNode: null, isConnected: true, closest: () => null }
}

/** A pointer target inside the composer's contenteditable (see editableChain). */
function insideTarget() {
  return editableChain().el
}

/** Counting fake document so we can prove the gesture listener is registered once. */
function makeFakeDocument() {
  const added = []
  const removed = []
  const doc = {
    addEventListener: (type, fn, capture) => added.push({ type, fn, capture }),
    removeEventListener: (type, fn, capture) => removed.push({ type, fn, capture }),
    hasFocus: () => true,
    activeElement: null,
  }
  return { doc, added, removed }
}

/** Fake window with a MANUAL timer queue (deterministic, no real sleeping). */
function makeFakeWindow(selection = null) {
  const queue = []
  let nextId = 1
  const win = {
    dispatched: 0,
    getSelection: () => selection,
    setTimeout: (fn) => {
      const id = nextId++
      queue.push({ id, fn })
      return id
    },
    clearTimeout: (id) => {
      const at = queue.findIndex((t) => t.id === id)
      if (at !== -1) queue.splice(at, 1)
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    dispatchEvent: () => {
      win.dispatched += 1
      return true
    },
  }
  const drain = () => {
    let guard = 0
    while (queue.length > 0 && guard++ < 500) queue.shift().fn()
  }
  return { win, queue, drain }
}

/** Install a fake window/document and reset the module's gesture state around `fn`. */
function withGestureEnv(env, fn) {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = env.win
  globalThis.document = env.doc
  __resetComposerGestureForTest()
  clearComposerFocusRequest()
  try {
    return fn()
  } finally {
    __resetComposerGestureForTest() // while the fake document is still installed
    clearComposerFocusRequest()
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  }
}

check('(f/unit) f1 a pointer-down OUTSIDE the composer aborts an armed retry loop', () => {
  const { doc } = makeFakeDocument()
  const { win, drain } = makeFakeWindow()
  withGestureEnv({ win, doc }, () => {
    let calls = 0
    const stop = scheduleComposerFocus(() => {
      calls += 1
      return false
    }, { attempts: 30, gapMs: 0 })
    eq(calls, 1, 'the arm-time tick ran once')
    noteComposerPointerDown(outsideTarget(), Date.now())
    drain()
    eq(calls, 1, 'no further focus() after the user pointed outside')
    stop()
  })
})

check('(f/unit) f2 a pointer-down INSIDE the composer does not abort the loop', () => {
  // Control run (no pointer-down at all) vs. run with an inside pointer-down: the
  // retry counts must be identical — the composer click is not a "user moved on"
  // gesture. (The absolute count is attempts+1: the arm-time tick plus each retry.)
  const count = (poke) => {
    const { doc } = makeFakeDocument()
    const { win, drain } = makeFakeWindow()
    return withGestureEnv({ win, doc }, () => {
      let calls = 0
      const stop = scheduleComposerFocus(() => {
        calls += 1
        return false
      }, { attempts: 3, gapMs: 0 })
      poke()
      drain()
      stop()
      return calls
    })
  }
  const baseline = count(() => {})
  const inside = count(() => noteComposerPointerDown(insideTarget(), Date.now()))
  eq(baseline, 4, 'arm-time tick + 3 retries')
  eq(inside, baseline, 'an inside pointer-down changes nothing')
})

check('(f/unit) f3 requestComposerFocus 100 ms after an outside pointer-down is refused', () => {
  const { doc, added } = makeFakeDocument()
  const { win } = makeFakeWindow()
  withGestureEnv({ win, doc }, () => {
    ensureComposerGestureListener()
    eq(added.length, 1, 'one capture-phase pointerdown listener')
    noteComposerPointerDown(outsideTarget(), Date.now() - 100)
    requestComposerFocus()
    eq(win.dispatched, 0, 'the deferred request dispatched no focus event')
    eq(composerFocusRequestedRecently(), false, 'the deferred request stamped nothing')
  })
})

check('(f/unit) f4 requestComposerFocus in the same task as an outside pointer-down still works', () => {
  const { doc } = makeFakeDocument()
  const { win } = makeFakeWindow()
  withGestureEnv({ win, doc }, () => {
    noteComposerPointerDown(outsideTarget(), Date.now()) // the session-row click itself
    requestComposerFocus()
    eq(win.dispatched, 1, 'the sync dispatch happened (age 0 ≤ 30 ms)')
    eq(composerFocusRequestedRecently(), true, 'the request was stamped')
  })
})

check('(f/unit) f5 requestComposerFocus with no recent pointer-down still works', () => {
  const { doc } = makeFakeDocument()
  // (i) literally no pointer-down recorded
  withGestureEnv({ win: makeFakeWindow().win, doc }, () => {
    const win = globalThis.window
    requestComposerFocus()
    eq(win.dispatched, 1, 'no pointer-down ⇒ the request goes through')
    eq(composerFocusRequestedRecently(), true, 'and is stamped')
  })
  // (ii) a stale pointer-down (age > 600 ms, e.g. the user clicked long ago)
  withGestureEnv({ win: makeFakeWindow().win, doc }, () => {
    const win = globalThis.window
    noteComposerPointerDown(outsideTarget(), Date.now() - (COMPOSER_DEFERRED_FOCUS_WINDOW_MS + 100))
    requestComposerFocus()
    eq(win.dispatched, 1, 'a stale pointer-down does not refuse the request')
    eq(composerFocusRequestedRecently(), true, 'and is stamped')
  })
  eq(COMPOSER_DEFERRED_FOCUS_MIN_MS, 30, 'the same-task window is 30 ms')
  eq(COMPOSER_DEFERRED_FOCUS_WINDOW_MS, 600, 'the deferred window is 600 ms')
})

check('(f/unit) f6 the gesture listener is registered at most once and reset clears state', () => {
  const { doc, added, removed } = makeFakeDocument()
  const { win } = makeFakeWindow()
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  globalThis.window = win
  globalThis.document = doc
  __resetComposerGestureForTest()
  try {
    ensureComposerGestureListener()
    ensureComposerGestureListener()
    eq(added.length, 1, 'two ensure() calls register exactly one listener')
    eq(added[0].type, 'pointerdown', 'the listener is for pointerdown')
    eq(added[0].capture, true, 'and it is a capture-phase listener')
    noteComposerPointerDown(outsideTarget(), Date.now() - 100)
    __resetComposerGestureForTest()
    eq(removed.length, 1, 'reset removes the listener it installed')
    clearComposerFocusRequest()
    // State is cleared: the old outside pointer-down can no longer refuse a request.
    requestComposerFocus()
    eq(win.dispatched, 1, 'after reset the deferred rule no longer blocks (state cleared)')
    eq(composerFocusRequestedRecently(), true, 'and the request is stamped')
  } finally {
    __resetComposerGestureForTest()
    clearComposerFocusRequest()
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  }
})

check('(f/src) the retry tick consults the gesture epoch and the sidebar timers survive', () => {
  const body = fnBody(focusSrc, 'const tick = () =>')
  ok(body.length > 0, 'tick body found in composerFocus.ts')
  ok(body.includes('gestureMovedOn()'), 'the tick bails when the user pointed outside')
  ok(
    body.indexOf('gestureMovedOn()') < body.indexOf('if (focus()) return'),
    'the gesture check runs BEFORE focus() can move the caret',
  )
  ok(/const epoch = gestureEpoch/.test(focusSrc), 'the epoch is captured at arm time')
  ok(
    /addEventListener\(\s*'pointerdown'/.test(focusSrc),
    'the capture-phase pointerdown listener is registered',
  )
  eq(
    (focusSrc.match(/addEventListener\(\s*'pointerdown'/g) || []).length,
    1,
    'no second pointerdown registration site',
  )
  ok(!/addEventListener\(\s*['"]focus['"]/.test(focusSrc), 'still no permanent window focus listener')
  const sidebarSrc = readFileSync(join(dir, '..', 'layout', 'LeftSidebar.tsx'), 'utf8')
  ok(
    /requestComposerFocus\(\)[\s\S]{0,400}window\.setTimeout\(\(\) => requestComposerFocus\(\), 150\)/.test(
      sidebarSrc,
    ),
    'the sidebar "focus the new composer" timers are kept (requestComposerFocus refuses the harmful case)',
  )
})

console.log(
  failed === 0
    ? `OK  composerSelection.selfcheck: all ${passed} assertions passed`
    : `ERR composerSelection.selfcheck: ${failed} of ${passed + failed} assertion(s) failed`,
)
process.exit(failed === 0 ? 0 : 1)