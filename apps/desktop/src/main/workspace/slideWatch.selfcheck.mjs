/**
 * slideWatch.selfcheck.mjs — gate for the slides/ set watcher (bug F5).
 *
 * Run: node apps/desktop/src/main/workspace/slideWatch.selfcheck.mjs
 *
 * Pure logic: fake fs-watch + fake clock + mutable id list, so no real
 * directory and no real timer. Negative control:
 *   FATIAO_SLIDEWATCH_NEGCTL=debounce0 node ...slideWatch.selfcheck.mjs
 * constructs the watcher with debounceMs 0 and a synchronous 0-delay timer —
 * the "burst coalesces into ONE digest" assertion then fails (exit 1), proving
 * the debounce is load-bearing.
 *
 * Rules:
 *   1 a burst of fs events coalesces into ONE digest per debounce window
 *   2 an unrelated change (same slide set — e.g. `index.tsx` content edit) fires ZERO callbacks
 *   3 added / removed ids are reported as a set diff
 *   4 repeated events after a reported change are idempotent (no duplicate callback)
 *   5 close() releases the watch + clears the pending digest
 *   6 listSlideIdsFromFs() reads real `slides/<id>/index.tsx` sets
 *   7 watch unavailable (inotify ENOSPC) → polling fallback still detects the set change
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromNodeModules = (context.parentURL ?? '').includes('/node_modules/')
    if (
      !fromNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { SlideIndexWatcher, listSlideIdsFromFs, DEFAULT_SLIDE_WATCH_DEBOUNCE_MS } = await import('./slideWatch.ts')

const NEG = process.env.FATIAO_SLIDEWATCH_NEGCTL || ''

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}
function eq(label, actual, expected) {
  assert(actual === expected, `${label}: ${JSON.stringify(actual)} === ${JSON.stringify(expected)}`)
}
const tick = () => new Promise((r) => setImmediate(r))
async function flush(n = 4) {
  for (let i = 0; i < n; i++) await tick()
}

class Clock {
  constructor() {
    this.now = 0
    this.timers = []
    this.setTimer = (fn, ms) => {
      if (ms <= 0) {
        // Synchronous 0-delay: makes `debounceMs: 0` observably different from a real debounce.
        fn()
        return { cleared: false, sync: true }
      }
      const t = { fn, at: this.now + ms, cleared: false }
      this.timers.push(t)
      return t
    }
    this.clearTimer = (t) => {
      if (t && typeof t === 'object') t.cleared = true
    }
  }
  pending() {
    return this.timers.filter((t) => !t.cleared).sort((a, b) => a.at - b.at)
  }
  advance(ms) {
    this.now += ms
    for (;;) {
      const due = this.pending().find((t) => t.at <= this.now)
      if (!due) break
      due.cleared = true
      due.fn()
    }
  }
}

function harness(initialIds = []) {
  const clock = new Clock()
  const listeners = []
  let closed = 0
  const state = { ids: [...initialIds] }
  const deps = {
    watch: (_dir, listener) => {
      listeners.push(listener)
      return {
        close: () => {
          closed++
        },
      }
    },
    listSlideIds: () => [...state.ids],
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    debounceMs: NEG === 'debounce0' ? 0 : DEFAULT_SLIDE_WATCH_DEBOUNCE_MS,
  }
  const watcher = new SlideIndexWatcher('/proj', deps)
  return {
    clock,
    state,
    watcher,
    get closed() {
      return closed
    },
    fire: (n = 1) => {
      for (let i = 0; i < n; i++) for (const l of listeners) l('rename', 'x')
    },
  }
}

// ── Rule 1: a burst coalesces into ONE digest ───────────────────────────────
{
  const h = harness(['getting-started'])
  h.watcher.start()
  const changes = []
  h.watcher.onChange((c) => changes.push(c))
  h.state.ids = ['getting-started', 'x1-sample']
  h.fire(5)
  await flush()
  eq('r1', changes.length, 0) // debounced: nothing until the window elapses
  h.clock.advance(DEFAULT_SLIDE_WATCH_DEBOUNCE_MS)
  eq('r1', changes.length, 1)
  eq('r1', h.watcher.digestCount, 1) // NEG=debounce0 → 5 digests → red
  assert(changes[0].added.join(',') === 'x1-sample' && changes[0].removed.length === 0, 'r1: diff reports the added slide')
  h.watcher.close()
}

// ── Rule 2: unrelated change (same set) → ZERO callbacks ────────────────────
{
  const h = harness(['a'])
  h.watcher.start()
  const changes = []
  h.watcher.onChange((c) => changes.push(c))
  // e.g. `slides/a/index.tsx` edited in place: the event fires, the SET does not change.
  h.fire(3)
  h.clock.advance(DEFAULT_SLIDE_WATCH_DEBOUNCE_MS)
  eq('r2', h.watcher.digestCount, 1)
  eq('r2', changes.length, 0)
  assert(h.watcher.digestCount === 1, 'r2: re-listed once, no refresh')
  h.watcher.close()
}

// ── Rule 3: removal reported ────────────────────────────────────────────────
{
  const h = harness(['a', 'b'])
  h.watcher.start()
  const changes = []
  h.watcher.onChange((c) => changes.push(c))
  h.state.ids = ['a']
  h.fire(1)
  h.clock.advance(DEFAULT_SLIDE_WATCH_DEBOUNCE_MS)
  eq('r3', changes.length, 1)
  assert(changes[0].removed.join(',') === 'b' && changes[0].added.length === 0, 'r3: diff reports the removed slide')
  h.watcher.close()
}

// ── Rule 4: idempotent — repeated events after a change do not re-fire ──────
{
  const h = harness(['a'])
  h.watcher.start()
  const changes = []
  h.watcher.onChange((c) => changes.push(c))
  h.state.ids = ['a', 'b']
  h.fire(2)
  h.clock.advance(DEFAULT_SLIDE_WATCH_DEBOUNCE_MS)
  eq('r4', changes.length, 1)
  // Same set, another burst → no new callback.
  h.fire(3)
  h.clock.advance(DEFAULT_SLIDE_WATCH_DEBOUNCE_MS)
  eq('r4', changes.length, 1)
  h.watcher.close()
}

// ── Rule 5: close() releases the watch and clears the pending digest ────────
{
  const h = harness(['a'])
  h.watcher.start()
  const changes = []
  h.watcher.onChange((c) => changes.push(c))
  h.state.ids = ['a', 'b']
  h.fire(1) // schedules a digest
  h.watcher.close()
  h.clock.advance(DEFAULT_SLIDE_WATCH_DEBOUNCE_MS)
  eq('r5', changes.length, 0) // pending digest was cleared
  eq('r5', h.closed, 1)
}

// ── Rule 6: real fs listing (no watch) ──────────────────────────────────────
{
  const root = mkdtempSync(join(tmpdir(), 'fatiao-slidewatch-'))
  try {
    mkdirSync(join(root, 'slides', 'a'), { recursive: true })
    writeFileSync(join(root, 'slides', 'a', 'index.tsx'), 'export default []\n')
    mkdirSync(join(root, 'slides', 'empty'), { recursive: true }) // no entry → not a slide
    mkdirSync(join(root, 'slides', 'b'), { recursive: true })
    writeFileSync(join(root, 'slides', 'b', 'index.jsx'), 'export default []\n')
    const ids = listSlideIdsFromFs(root)
    eq('r6', ids.join(','), 'a,b')
    rmSync(join(root, 'slides', 'b'), { recursive: true, force: true })
    eq('r6', listSlideIdsFromFs(root).join(','), 'a')
    rmSync(join(root, 'slides', 'a'), { recursive: true, force: true })
    eq('r6', listSlideIdsFromFs(root).join(','), '')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ── Rule 7: watch throws (inotify exhausted) → polling fallback ────────────
{
  const clock = new Clock()
  const state = { ids: ['a'] }
  const watcher = new SlideIndexWatcher('/proj', {
    watch: () => {
      throw new Error('ENOSPC: System limit for number of file watchers reached')
    },
    listSlideIds: () => [...state.ids],
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    debounceMs: DEFAULT_SLIDE_WATCH_DEBOUNCE_MS,
    pollMs: 1000,
  })
  watcher.start()
  const changes = []
  watcher.onChange((c) => changes.push(c))
  state.ids = ['a', 'b']
  clock.advance(1000)
  eq('r7', changes.length, 1)
  assert(changes[0].added.join(',') === 'b', 'r7: poll detected the added slide')
  watcher.close()
  state.ids = ['a', 'b', 'c']
  clock.advance(2000)
  eq('r7', changes.length, 1) // closed → no more polling ticks
}

console.log('\nslideWatch.selfcheck: all passed')
