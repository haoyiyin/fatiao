#!/usr/bin/env node
/**
 * persistCadence selfcheck — host-qa-1023 §1, plain node, NO Electron, NO network.
 *
 * Defect it pins (measured on a real turn, red build): writes to
 * `fatiao.sessions.v1` during the turn + 20 s = 0, and the only stored value was
 * the boot write `{"sessions": []}`. The persist effect
 * was a bare 400 ms debounce whose cleanup cancelled the pending timer on EVERY
 * `store` change; during a turn the store changes many times per second, so the
 * timer was always cancelled before it fired and only the visibilitychange/
 * beforeunload flush ever wrote. A `kill -9` therefore lost the whole session.
 *
 * Asserts:
 *   ① SAVE_MAX_INTERVAL_MS is one module constant = 5000, and SAVE_DEBOUNCE_MS
 *      is a trailing debounce strictly inside it (no per-call option object);
 *   ② the REAL `createPersistCadence` body (sliced out of SessionContext.tsx
 *      verbatim, types stripped) driven by a fake clock: a single change is
 *      debounced (not written synchronously), then lands on the trailing edge;
 *   ③ a change stream LONGER than the max interval produces saves — and at least
 *      floor(elapsed / SAVE_MAX_INTERVAL_MS) of them, i.e. the gap between two
 *      writes never exceeds the max wait;
 *   ④ the write carries the LATEST store (the reader is called at fire time, so a
 *      delta that arrived after the timer was armed is not lost);
 *   ⑤ NEGATIVE CONTROL, kept in the suite: the same harness with the max-wait
 *      neutered (the pre-§1 bare debounce) produces ZERO saves for the same
 *      stream. This is the mutation that must turn this file red;
 *   ⑥ source-level wiring in SessionContext.tsx: the persist effect calls
 *      cadence.touch() and has NO cleanup that cancels the timer; the cadence is
 *      built with `() => storeRef.current` (read at fire time) and `saveSessions`;
 *      and the F3 visibilitychange+beforeunload flush is left exactly as it was.
 *
 * Run: node apps/desktop/scripts/persistCadence.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url)) // .../apps/desktop/scripts
const REPO = resolve(HERE, '..', '..', '..')
const SRC_REL = 'apps/desktop/src/renderer/src/state/SessionContext.tsx'
const src = readFileSync(join(REPO, SRC_REL), 'utf8')

let passed = 0
const failures = []
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (e) {
    failures.push(`${name}: ${e.message}`)
    console.log(`  FAIL ${name} — ${e.message}`)
  }
}

const num = (name) => {
  const m = new RegExp(`export const ${name} = (\\d+)`).exec(src)
  assert.ok(m, `${name} must be a module-level numeric constant in ${SRC_REL}`)
  return Number(m[1])
}
const DEBOUNCE = num('SAVE_DEBOUNCE_MS')
const MAX_WAIT = num('SAVE_MAX_INTERVAL_MS')

/** Slice `export function createPersistCadence(...) { ... }` out of the real file. */
function grabFunction(text, name) {
  const start = text.indexOf(`export function ${name}(`)
  assert.ok(start > 0, `${name} not found in ${SRC_REL}`)
  const brace = text.indexOf('{', text.indexOf(')', start))
  assert.ok(brace > 0, `${name}: no body`)
  let depth = 0
  let end = -1
  for (let i = brace; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  assert.ok(end > 0, `${name}: unbalanced body`)
  return text.slice(start, end).replace(/^export /, '')
}

const CADENCE_SRC = grabFunction(src, 'createPersistCadence')

/** The pre-§1 behaviour, for the negative control: a debounce with NO max wait. */
const BARE_DEBOUNCE_SRC = `
function createPersistCadence(read, write) {
  let timer = null
  const fire = () => { timer = null; write(read()) }
  const touch = () => {
    if (timer !== null) window.clearTimeout(timer)
    timer = window.setTimeout(fire, SAVE_DEBOUNCE_MS)
    return false
  }
  return { touch, cancel: () => { if (timer !== null) { window.clearTimeout(timer); timer = null } }, lastSaveAt: () => 0 }
}
`

/** Fake clock + fake window timers; `run(fn)` gets { advance, now, pending }. */
function withFakeClock(run) {
  const timers = new Map()
  let now = 1_000_000
  let seq = 1
  const savedWindow = globalThis.window
  globalThis.window = {
    setTimeout(fn, ms) {
      const id = seq++
      timers.set(id, { fn, at: now + Math.max(0, ms || 0) })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
  }
  const clock = {
    now: () => now,
    pending: () => timers.size,
    advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])
        if (!due.length) break
        const [id, t] = due[0]
        timers.delete(id)
        now = t.at
        t.fn()
      }
      now = target
    },
  }
  try {
    return run(clock)
  } finally {
    globalThis.window = savedWindow
  }
}

const { transformSync } = await import('esbuild')

/** Build a cadence from the REAL source (or the mutated body for ⑤).
 * `Date` and `window` are injected so the sliced body reads the fake clock and the
 * fake timer queue instead of wall time / real timers. */
function makeCadence(clock, bodySrc = CADENCE_SRC) {
  const wrapped = `
    const SAVE_DEBOUNCE_MS = ${DEBOUNCE}
    const SAVE_MAX_INTERVAL_MS = ${MAX_WAIT}
    ${bodySrc}
    module.exports = { createPersistCadence }
  `
  const js = transformSync(wrapped, { loader: 'ts', format: 'cjs', target: 'node20' }).code
  const moduleObj = { exports: {} }
  new Function('module', 'exports', 'Date', 'window', js)(moduleObj, moduleObj.exports, { now: () => clock.now() }, globalThis.window)
  return moduleObj.exports.createPersistCadence
}

// ── ① constants ────────────────────────────────────────────────────────────────
check('SAVE_MAX_INTERVAL_MS is the single 5000 ms max wait; debounce sits inside it', () => {
  assert.equal(MAX_WAIT, 5000, 'max wait must be 5000 ms (§1)')
  assert.ok(DEBOUNCE > 0 && DEBOUNCE < MAX_WAIT, `debounce ${DEBOUNCE} must be < max wait ${MAX_WAIT}`)
  const declarations = src.match(/const SAVE_MAX_INTERVAL_MS =/g)?.length ?? 0
  assert.equal(declarations, 1, 'SAVE_MAX_INTERVAL_MS is declared exactly once (one module constant)')
  assert.match(
    src,
    /function createPersistCadence\(read: \(\) => SessionsStore, write: \(store: SessionsStore\) => void\)/,
    'no option object and no per-call interval: the cadence takes only a reader and a writer',
  )
})

// ── ② trailing edge ────────────────────────────────────────────────────────────
check('a single store change is debounced, then written on the trailing edge', () => {
  withFakeClock((clock) => {
    const createPersistCadence = makeCadence(clock)
    const writes = []
    let store = { n: 1 }
    const cad = createPersistCadence(() => store, (s) => writes.push(s))
    cad.touch()
    assert.equal(writes.length, 0, 'must NOT write synchronously (the debounce exists for jank)')
    assert.equal(clock.pending(), 1, 'exactly one pending timer')
    clock.advance(DEBOUNCE - 1)
    assert.equal(writes.length, 0, 'still debouncing just before the trailing edge')
    clock.advance(1)
    assert.equal(writes.length, 1, 'written on the trailing edge')
    assert.deepEqual(writes[0], { n: 1 })
    assert.equal(clock.pending(), 0, 'timer cleared after firing')
  })
})

// ── ③ a stream longer than the max wait still lands writes (the actual bug) ────
check('a 30 s change stream (every 100 ms) produces bounded, periodic writes', () => {
  withFakeClock((clock) => {
    const createPersistCadence = makeCadence(clock)
    const writes = []
    let store = { n: 0 }
    const cad = createPersistCadence(() => store, (s) => writes.push({ at: clock.now(), n: s.n }))
    const STREAM_MS = 30_000
    for (let t = 0; t < STREAM_MS; t += 100) {
      store = { n: t / 100 + 1 }
      cad.touch()
      clock.advance(100)
    }
    assert.ok(writes.length >= 1, `a stream longer than the max wait MUST produce a saveSerial call (got ${writes.length})`)
    assert.ok(
      writes.length >= Math.floor(STREAM_MS / MAX_WAIT) - 1,
      `writes must be at least one per max wait (got ${writes.length}, want >= ${Math.floor(STREAM_MS / MAX_WAIT) - 1})`,
    )
    // no two writes further apart than the max wait
    let prev = 1_000_000
    for (const w of writes) {
      assert.ok(w.at - prev <= MAX_WAIT, `gap between writes ${w.at - prev} ms must be <= ${MAX_WAIT} ms`)
      prev = w.at
    }
    // the last change is carried, i.e. a write happened inside the final max-wait window
    assert.ok(clock.now() - prev <= MAX_WAIT, 'the tail of the stream is persisted, not left pending')
    console.log(`      stream 30 s -> ${writes.length} writes: ${writes.map((w) => w.n).join(',')}`)
  })
})

// ── ④ latest state at fire time ────────────────────────────────────────────────
check('the write reads the store at fire time, not the snapshot armed with the timer', () => {
  withFakeClock((clock) => {
    const createPersistCadence = makeCadence(clock)
    const writes = []
    let store = { v: 'armed' }
    const cad = createPersistCadence(() => store, (s) => writes.push(s.v))
    cad.touch()
    store = { v: 'changed-after-arm' } // a delta lands while the timer is pending
    clock.advance(DEBOUNCE)
    assert.deepEqual(writes, ['changed-after-arm'], 'must write the LATEST state (storeRef.current)')
  })
})

// ── ⑤ negative control: max wait removed ⇒ zero writes ────────────────────────
check('NEGATIVE CONTROL: without the max wait the same stream produces ZERO writes', () => {
  withFakeClock((clock) => {
    const createPersistCadence = makeCadence(clock, BARE_DEBOUNCE_SRC)
    const writes = []
    let store = { n: 0 }
    const cad = createPersistCadence(() => store, (s) => writes.push(s))
    for (let t = 0; t < 30_000; t += 100) {
      store = { n: t / 100 + 1 }
      cad.touch()
      clock.advance(100)
    }
    assert.equal(writes.length, 0, `bare debounce must lose every write (got ${writes.length}) — this is the §1 bug`)
  })
})

// ── ⑥ source wiring ───────────────────────────────────────────────────────────
check('persist effect calls cadence.touch() and has NO cleanup that cancels the timer', () => {
  const eff = /useEffect\(\(\) => \{\n\s*persistCadenceRef\.current\?\.touch\(\)\n\s*\}, \[store\]\)/.exec(src)
  assert.ok(eff, 'the [store] persist effect must call persistCadenceRef.current?.touch()')
  assert.ok(
    !/useEffect\(\(\) => \{\s*const id = window\.setTimeout\(\(\) => saveSessions\(store\)/.test(src),
    'the old bare debounce (saveSessions(store) in a cancel-on-change effect) must be gone',
  )
})

check('the cadence is wired to storeRef.current at fire time and to saveSessions', () => {
  assert.match(
    src,
    /createPersistCadence\(\(\) => storeRef\.current, \(s\) => saveSessions\(s\)\)/,
    'cadence must be created with a reader over storeRef.current and saveSessions as the writer',
  )
})

check('F3 immediate flush on visibilitychange/beforeunload is byte-for-byte unchanged', () => {
  const flush = `  // F3: immediate flush on hide/close —堵 400ms 尾丢 (visibilitychange + beforeunload)
  useEffect(() => {
    const flush = () => {
      try { saveSessions(storeRef.current) } catch {}
    }
    const onVis = () => { if (document.visibilityState === 'hidden') flush() }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('beforeunload', flush)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('beforeunload', flush)
    }
  }, [])`
  assert.ok(src.includes(flush), 'F3 flush block must stay exactly as-is')
})

console.log(`\npersistCadence.selfcheck: ${passed} passed, ${failures.length} failed`)
if (failures.length) {
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(1)
}
console.log('RESULT: PASS')
