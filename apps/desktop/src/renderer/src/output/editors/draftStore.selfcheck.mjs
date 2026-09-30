#!/usr/bin/env node
/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/draftStore.selfcheck.mjs
 *
 * Headless verification of the draft state machine (draftStore.ts): the exact
 * behaviour that used to live inline in useArtifactDraft and could only be
 * hand-tested — one save per typing burst, coalesced undo, structural pushes
 * never merging, flush-on-demand, no-op suppression, saving/error surfacing.
 *
 * Deterministic: fake clock + fake timers + an injected `persist`; nothing
 * waits on real time and the module never touches Date.now / setTimeout itself.
 */
import { SAVE_DEBOUNCE_MS, createDraftStore } from './draftStore.ts'

let pass = 0
let fail = 0

function ok(cond, label) {
  if (cond) {
    pass++
    console.log('PASS:', label)
  } else {
    fail++
    console.log('FAIL:', label)
  }
}
function eq(actual, expected, label) {
  ok(Object.is(actual, expected), `${label} (got ${String(actual)}, want ${String(expected)})`)
}

/** Drain pending microtasks so async persist() completions settle. */
async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

/**
 * Fake clock + timer pair. `advance` fires due timers oldest-first (id breaks
 * ties), never relying on real time.
 */
function createFakeClock() {
  let ms = 0
  let nextId = 1
  const pending = new Map() // id -> { fn, at }
  return {
    now: () => ms,
    timers: {
      setTimer(fn, delay) {
        const id = nextId++
        pending.set(id, { fn, at: ms + delay })
        return id
      },
      clearTimer(id) {
        if (id !== null && id !== undefined) pending.delete(id)
      },
    },
    advance(delta) {
      const target = ms + delta
      for (;;) {
        let pick = null
        for (const [id, t] of pending) {
          if (t.at > target) continue
          if (pick === null || t.at < pick.t.at || (t.at === pick.t.at && id < pick.id)) pick = { id, t }
        }
        if (pick === null) break
        ms = pick.t.at
        pending.delete(pick.id)
        pick.t.fn()
      }
      ms = target
    },
    pendingCount: () => pending.size,
  }
}

/** Minimal harness: strings as content, records every persist call. */
function harness(opts = {}) {
  const clock = createFakeClock()
  const calls = []
  const errors = []
  const store = createDraftStore({
    initial: opts.initial ?? '',
    isEqual: opts.isEqual,
    shouldPush: opts.shouldPush,
    now: clock.now,
    timers: clock.timers,
    persist: (content) => {
      calls.push(content)
      return opts.persist ? opts.persist(content) : undefined
    },
    onState: opts.onState,
    onError: (e) => errors.push(e),
  })
  return { clock, calls, errors, store }
}

eq(SAVE_DEBOUNCE_MS, 900, 'SAVE_DEBOUNCE_MS is the single 900ms cadence')

// ─────────────────────────────────────────────────────────────────────────────
// (a) a burst of setDraft calls inside 900ms -> ONE persist, ONE undo step
// ─────────────────────────────────────────────────────────────────────────────
{
  const { clock, calls, store } = harness()
  for (let i = 1; i <= 12; i++) {
    clock.advance(50)
    store.setDraft('x'.repeat(i))
  }
  eq(calls.length, 0, 'a: no persist before the debounce elapses')
  eq(clock.pendingCount(), 1, 'a: burst reschedules a single timer (not 12)')
  eq(store.getState().content, 'x'.repeat(12), 'a: content tracks the last keystroke')
  ok(store.getState().dirty, 'a: dirty while unsaved')
  ok(store.getState().canUndo, 'a: canUndo after the burst')

  clock.advance(900)
  eq(calls.length, 1, 'a: burst within 900ms -> exactly ONE persist')
  eq(calls[0], 'x'.repeat(12), 'a: the persist carries the final content')
  await settle()
  ok(!store.getState().dirty, 'a: clean after the save lands')
  ok(!store.getState().saving, 'a: saving cleared after resolve')

  ok(store.undo(), 'a: undo reports a content change')
  eq(store.getState().content, '', 'a: one undo reverts the whole burst to the initial state')
  ok(!store.getState().canUndo, 'a: single Ctrl+Z was enough (no per-keystroke steps)')
  ok(store.getState().canRedo, 'a: redo available after undo')
  ok(store.redo(), 'a: redo reports a content change')
  eq(store.getState().content, 'x'.repeat(12), 'a: redo restores the burst')
  ok(!store.getState().canRedo, 'a: redo stack drained')
}

// ─────────────────────────────────────────────────────────────────────────────
// (b) a gap > 900ms -> TWO undo steps (and one persist per settled burst)
// ─────────────────────────────────────────────────────────────────────────────
{
  const { clock, calls, store } = harness()
  store.setDraft('a')
  clock.advance(901) // > COALESCE_MS: closes the window (the save also fires at 900)
  store.setDraft('ab')
  clock.advance(900)
  eq(calls.length, 2, 'b: two settled bursts -> two persists')
  ok(store.undo(), 'b: first undo works')
  eq(store.getState().content, 'a', 'b: first undo lands on the previous step')
  ok(store.undo(), 'b: second undo works')
  eq(store.getState().content, '', 'b: second undo reaches the initial state')
  ok(!store.undo(), 'b: third undo reports NO change (stack empty)')
  eq(store.getState().content, '', 'b: content untouched by a no-op undo')

  // gap of exactly 900ms still coalesces (<=), 901ms does not
  const c1 = harness()
  c1.store.setDraft('a')
  c1.clock.advance(900)
  c1.store.setDraft('ab')
  c1.clock.advance(900)
  ok(c1.store.undo() && c1.store.getState().content === '', 'b: gap == 900ms still coalesces')
  const c2 = harness()
  c2.store.setDraft('a')
  c2.clock.advance(901)
  c2.store.setDraft('ab')
  c2.clock.advance(900)
  ok(c2.store.undo() && c2.store.getState().content === 'a', 'b: gap of 901ms starts a new step')
}

// ─────────────────────────────────────────────────────────────────────────────
// (c) a 'structural' push never merges, even mid-burst
// ─────────────────────────────────────────────────────────────────────────────
{
  const { clock, store } = harness()
  store.setDraft('a') // t=0
  clock.advance(10)
  store.setDraft('ab') // t=10, coalesces into the text burst
  clock.advance(10)
  store.setDraft('abc', 'structural') // t=20, must NOT coalesce
  clock.advance(10)
  store.setDraft('abcd') // t=30, prev push was structural -> new step
  ok(store.undo(), 'c: undo after structural')
  eq(store.getState().content, 'abc', 'c: first undo stops at the structural boundary')
  ok(store.undo(), 'c: undo again')
  eq(store.getState().content, 'ab', 'c: second undo skips the whole coalesced burst (a+ab are one step)')
  ok(store.undo(), 'c: undo a third time')
  eq(store.getState().content, '', 'c: third undo reaches the initial state')
  ok(!store.undo(), 'c: structural burst produced exactly 3 steps (not 1, not 4)')

  // default kind is 'text'
  const d = harness()
  d.store.setDraft('a')
  d.clock.advance(10)
  d.store.setDraft('ab')
  d.clock.advance(900)
  ok(d.store.undo() && d.store.getState().content === '', 'c: setDraft(next) with one arg defaults to kind "text" (coalesces)')
}

// ─────────────────────────────────────────────────────────────────────────────
// (d) flush() persists immediately and cancels the pending timer
// ─────────────────────────────────────────────────────────────────────────────
{
  const { clock, calls, store } = harness()
  store.setDraft('typing')
  eq(clock.pendingCount(), 1, 'd: one timer pending after setDraft')
  store.flush()
  eq(calls.length, 1, 'd: flush persists immediately')
  eq(calls[0], 'typing', 'd: flush persists the current content')
  eq(clock.pendingCount(), 0, 'd: flush cancelled the pending timer')
  clock.advance(5000)
  eq(calls.length, 1, 'd: no duplicate persist from the cancelled timer')

  // flush when clean is a no-op (no spurious IPC)
  const c = harness()
  c.store.flush()
  eq(c.calls.length, 0, 'd: flush on a clean store does not persist')
  // ...and a repeated flush after a settled save does not re-send
  const e = harness()
  e.store.setDraft('a')
  e.store.flush()
  await settle()
  e.store.flush()
  eq(e.calls.length, 1, 'd: second flush after the save landed does not re-persist')
}

// ─────────────────────────────────────────────────────────────────────────────
// (e) a no-op setDraft neither persists nor pushes history
// ─────────────────────────────────────────────────────────────────────────────
{
  const { clock, calls, store } = harness()
  store.setDraft('same')
  store.setDraft('same') // identical content
  store.setDraft('same', 'structural') // identical content, different kind
  eq(clock.pendingCount(), 1, 'e: no-op pushes do not arm extra timers')
  clock.advance(900)
  eq(calls.length, 1, 'e: no-op pushes do not persist')
  ok(store.undo(), 'e: undo works')
  eq(store.getState().content, '', 'e: history has exactly one step (no-op opened none)')
  ok(!store.undo(), 'e: no second step from the no-op pushes')

  // custom isEqual (object identity / structural) is honoured
  const c = harness({ initial: { v: 1 }, isEqual: (a, b) => a.v === b.v })
  c.store.setDraft({ v: 2 })
  c.store.setDraft({ v: 2 }) // equal by isEqual, different object
  c.clock.advance(900)
  eq(c.calls.length, 1, 'e: custom isEqual suppresses the no-op push')
  ok(c.store.undo() && c.store.getState().content.v === 1, 'e: custom isEqual -> single undo step')
}

// ─────────────────────────────────────────────────────────────────────────────
// (f) undo/redo debounce a save of the reverted content (like any edit)
// ─────────────────────────────────────────────────────────────────────────────
{
  const { clock, calls, store } = harness()
  store.setDraft('a')
  clock.advance(SAVE_DEBOUNCE_MS) // persists 'a'
  await settle()
  store.setDraft('ab')
  eq(clock.pendingCount(), 1, 'f: timer armed for the second edit')
  ok(store.undo(), 'f: undo reports true')
  eq(clock.pendingCount(), 1, 'f: undo reschedules the debounced save')
  ok(store.getState().dirty, 'f: reverted-to value differs from lastSaved -> dirty')
  clock.advance(SAVE_DEBOUNCE_MS)
  eq(calls.length, 2, 'f: undo debounce fires exactly one persist')
  eq(calls[1], '', 'f: persist carries the REVERTED content')
  await settle()
  ok(!store.getState().dirty, 'f: reverted content is clean once the save lands')

  ok(store.redo(), 'f: redo reports true')
  eq(store.getState().content, 'ab', 'f: redo restores the edit')
  eq(clock.pendingCount(), 1, 'f: redo reschedules the debounced save')
  clock.advance(SAVE_DEBOUNCE_MS)
  eq(calls.length, 3, 'f: redo debounce persists')
  eq(calls[2], 'ab', 'f: persist carries the redone content')
  await settle()

  // undo back to the value already on disk: clean immediately, no persist
  const u = harness()
  u.store.setDraft('a')
  u.clock.advance(SAVE_DEBOUNCE_MS + 1) // persists 'a'; next push opens a new step
  await settle()
  u.store.setDraft('ab')
  ok(u.store.undo(), 'f: undo reports true')
  eq(u.store.getState().content, 'a', 'f: undo lands back on the saved value')
  ok(!u.store.getState().dirty, 'f: undo back to the saved value is clean immediately')
  eq(u.clock.pendingCount(), 1, 'f: the debounced save is still rescheduled')
  u.clock.advance(SAVE_DEBOUNCE_MS)
  eq(u.calls.length, 1, 'f: undo back to the saved value never persists again (runPersist no-op)')
  ok(!u.store.getState().dirty, 'f: still clean after the debounce')

  // no-op undo/redo (empty stack) neither reschedules nor persists
  const n = harness()
  ok(!n.store.undo(), 'f: undo on an empty stack reports false')
  ok(!n.store.redo(), 'f: redo on an empty stack reports false')
  eq(n.clock.pendingCount(), 0, 'f: no-op undo/redo arms no timer')
  n.clock.advance(SAVE_DEBOUNCE_MS)
  eq(n.calls.length, 0, 'f: no-op undo/redo never persists')
  ok(!n.store.getState().dirty, 'f: no-op undo/redo leaves the store clean')
}

// ─────────────────────────────────────────────────────────────────────────────
// (g) async persist toggles `saving`; a rejection is surfaced, never thrown
// ─────────────────────────────────────────────────────────────────────────────
{
  let resolve
  const gate = new Promise((r) => {
    resolve = r
  })
  const { clock, calls, store } = harness({ persist: () => gate })
  store.setDraft('pending')
  clock.advance(900)
  eq(calls.length, 1, 'g: persist started when the debounce fired')
  ok(store.getState().saving, 'g: saving is true while persist is in flight')
  resolve()
  await settle()
  ok(!store.getState().saving, 'g: saving returns to false once persist resolves')
  ok(!store.getState().dirty, 'g: resolved persist marks the content saved')
  eq(store.getState().saveError, null, 'g: no error on success')

  // rejection
  const boom = new Error('disk on fire')
  const r = harness({ persist: () => Promise.reject(boom) })
  let threw = false
  try {
    r.store.setDraft('bad')
    r.store.flush()
    await settle()
  } catch {
    threw = true
  }
  ok(!threw, 'g: a rejected persist never throws into the caller (React-safe)')
  eq(r.calls.length, 1, 'g: the failing persist was attempted once')
  eq(r.store.getState().saveError, 'disk on fire', 'g: rejection surfaced as state.saveError')
  eq(r.errors.length, 1, 'g: rejection surfaced through the onError seam')
  ok(r.errors[0] === boom, 'g: onError receives the original error object')
  ok(!r.store.getState().saving, 'g: saving cleared after the failure')
  ok(r.store.getState().dirty, 'g: content stays dirty after a failed save (retryable)')

  // a synchronously throwing persist is contained too
  const t = harness({
    persist: () => {
      throw new Error('sync boom')
    },
  })
  let threwSync = false
  try {
    t.store.setDraft('x')
    t.store.flush()
    await settle()
  } catch {
    threwSync = true
  }
  ok(!threwSync, 'g: a synchronously throwing persist never reaches the caller')
  eq(t.store.getState().saveError, 'sync boom', 'g: sync throw surfaced as saveError')
  ok(!t.store.getState().saving, 'g: saving cleared after the sync throw')
}

// ─────────────────────────────────────────────────────────────────────────────
// (h) seams, view shape, reset / markSaved / dispose
// ─────────────────────────────────────────────────────────────────────────────
{
  const { clock, calls, store } = harness()
  const v = store.getState()
  eq(Object.keys(v).sort().join(','), 'canRedo,canUndo,content,dirty,lastSaved,saveError,saving', 'h: getState exposes the documented view keys')
  eq(v.content, '', 'h: initial content')
  ok(!v.dirty, 'h: not dirty initially')
  ok(!v.canUndo && !v.canRedo, 'h: no history initially')
  ok(!v.saving, 'h: not saving initially')
  eq(v.saveError, null, 'h: no error initially')

  // onState fires on every visible transition
  const seen = []
  const n = harness({ onState: (s) => seen.push(s.content) })
  n.store.setDraft('a')
  n.store.setDraft('a') // no-op -> no emission
  n.store.undo()
  n.store.redo()
  eq(seen.join('|'), 'a||a', 'h: onState emitted for setDraft/undo/redo, not for the no-op')

  // reset clears history + dirty
  const z = harness()
  z.store.setDraft('a')
  z.store.reset('loaded')
  eq(z.store.getState().content, 'loaded', 'h: reset replaces content')
  ok(!z.store.getState().canUndo, 'h: reset clears undo history')
  ok(!z.store.getState().dirty, 'h: reset clears dirty')
  eq(z.clock.pendingCount(), 0, 'h: reset cancels the pending save')
  z.clock.advance(5000)
  eq(z.calls.length, 0, 'h: nothing persisted after reset')

  // markSaved without touching history
  const m = harness()
  m.store.setDraft('a')
  m.store.markSaved('a')
  ok(!m.store.getState().dirty, 'h: markSaved clears dirty')
  ok(m.store.getState().canUndo, 'h: markSaved keeps undo history')
  m.clock.advance(900)
  eq(m.calls.length, 0, 'h: markSaved content is not re-persisted')

  // dispose cancels without persisting
  const p = harness()
  p.store.setDraft('a')
  p.store.dispose()
  eq(p.clock.pendingCount(), 0, 'h: dispose cancels the timer')
  p.clock.advance(5000)
  eq(p.calls.length, 0, 'h: dispose does not persist')

  // shouldPush gate: content updates, history does not grow
  const g = harness({ shouldPush: () => false })
  g.store.setDraft('a')
  eq(g.store.getState().content, 'a', 'h: shouldPush=false still updates content')
  ok(!g.store.getState().canUndo, 'h: shouldPush=false records no undo step')
  g.clock.advance(900)
  eq(g.calls.length, 1, 'h: shouldPush=false still persists')
  await settle()
}

// ─────────────────────────────────────────────────────────────────────────────
// (i) purity: no wall-clock / timer access from module logic
// ─────────────────────────────────────────────────────────────────────────────
{
  const src = await import('node:fs').then((fs) =>
    fs.readFileSync(new URL('./draftStore.ts', import.meta.url), 'utf8'),
  )
  const body = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\s\/\/.*$/gm, ' ')
  ok(!/Date\.now/.test(body), 'i: no Date.now() in draftStore logic')
  ok(!/\bsetTimeout\b/.test(body), 'i: no setTimeout in draftStore logic')
  ok(!/\bclearTimeout\b/.test(body), 'i: no clearTimeout in draftStore logic')
  ok(!/\bwindow\b/.test(body), 'i: no window access in draftStore')
  ok(!/from 'react'/.test(body), 'i: no React import in draftStore')
  // the injected seams are actually used
  ok(/timers\.setTimer/.test(body), 'i: scheduling goes through timers.setTimer')
  ok(/now\(\)/.test(body), 'i: time is read through the now() seam')
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
