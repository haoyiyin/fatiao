#!/usr/bin/env node
/**
 * heroDraftPersist selfcheck — host-qa-1023 §2, plain node, NO Electron, NO network.
 *
 * Defect it pins: an unsent draft typed on the New Task hero had no session row to
 * carry it (`toPersistedStore()` deliberately drops never-sent rows, which is also
 * what keeps attach-only drafts out of the sidebar), so `kill -9` lost the text:
 *   A (hero, no session yet):  pre-kill "DRAFT_A_hero_…"  post-crash ""   ← LOST
 *   B (inside a session):      pre-kill "DRAFT_B_session_…" post-crash same ← kept
 *
 * Asserts, against the REAL modules:
 *   ① storage.ts: STORAGE_KEY_HERO_DRAFT is 'fatiao.newtask.draft.v1';
 *   ② non-empty text round-trips through saveHeroDraft/loadHeroDraft;
 *   ③ empty / whitespace-only / invisible-only text REMOVES the key — no "" left
 *      behind, `getItem(key) === null` (the exact acceptance line);
 *   ④ the pre-§2 key 'fatiao.draft.v1' is adopted once and retired: after a load
 *      only ONE hero-draft key exists, so the rename cannot lose an in-flight draft
 *      and cannot leave two carriers fighting;
 *   ⑤ the write cadence is a trailing debounce with a 5000 ms MAX WAIT: driving the
 *      page's own scheduleHeroDraft/flushHeroDraft bodies (extracted verbatim, types
 *      stripped with esbuild) through fake timers lands a save while the user keeps
 *      typing, carries the LATEST text, and stops being armed forever. Removing the
 *      max-wait makes it fail (mutation check at the end);
 *   ⑥ the send path consumes the draft (clear on admission, before `await onSubmit`);
 *   ⑦ no regression of the design constraint: the hero draft never becomes a session
 *      row — toPersistedStore still drops a never-sent placeholder, and the page
 *      still creates a session only AFTER the upload resolves.
 *
 * Run: node apps/desktop/scripts/heroDraftPersist.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

const HERE = dirname(fileURLToPath(import.meta.url)) // .../apps/desktop/scripts
const DESKTOP = resolve(HERE, '..') // .../apps/desktop
const REPO = resolve(DESKTOP, '..', '..')
const read = (rel) => readFileSync(join(REPO, rel), 'utf8')

// Source files use extensionless relative imports (bundler resolution); plain node
// needs the .ts appended. Nothing is stubbed: storage.ts imports its settings/types
// with `import type` only, which node's type stripping erases.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

class MemStorage {
  constructor() { this.m = new Map() }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null }
  setItem(k, v) { this.m.set(k, String(v)) }
  removeItem(k) { this.m.delete(k) }
  clear() { this.m.clear() }
  keys() { return [...this.m.keys()] }
}
globalThis.localStorage = new MemStorage()
if (!globalThis.window) globalThis.window = globalThis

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

const storage = await import('../src/renderer/src/state/storage.ts')
const ntpSrc = read('apps/desktop/src/renderer/src/chat/NewTaskPage.tsx')

const KEY = 'fatiao.newtask.draft.v1'
const LEGACY_KEY = 'fatiao.draft.v1'

// ── ① key literal ───────────────────────────────────────────────────────────────
check("STORAGE_KEY_HERO_DRAFT is 'fatiao.newtask.draft.v1'", () => {
  assert.equal(storage.STORAGE_KEY_HERO_DRAFT, KEY)
  assert.equal(typeof storage.loadHeroDraft, 'function')
  assert.equal(typeof storage.saveHeroDraft, 'function')
})

// ── ② round-trip ────────────────────────────────────────────────────────────────
check('non-empty draft round-trips through the helper', () => {
  localStorage.clear()
  const text = 'DRAFT_A_hero_4f2a — line 1\nline 2 字'
  storage.saveHeroDraft(text)
  assert.equal(localStorage.getItem(KEY), text, 'raw value is the text, not JSON/quoted')
  assert.equal(storage.loadHeroDraft(), text)
})

// ── ③ empty removes the key (the acceptance line) ───────────────────────────────
check('empty text REMOVES the key (getItem === null, no "" left behind)', () => {
  localStorage.clear()
  storage.saveHeroDraft('something')
  assert.equal(localStorage.getItem(KEY), 'something')
  storage.saveHeroDraft('')
  assert.equal(localStorage.getItem(KEY), null, 'getItem must be null after an empty save')
  assert.equal(storage.loadHeroDraft(), '')
  assert.deepEqual(localStorage.keys(), [], 'no hero-draft key at all after an empty save')
})

check('whitespace-only and invisible-only text also remove the key', () => {
  for (const blank of ['   ', '\n\t \r\n', '\u200B\u200C\u200D\u2060\uFEFF', ' \u200B \n']) {
    localStorage.clear()
    storage.saveHeroDraft('kept')
    storage.saveHeroDraft(blank)
    assert.equal(localStorage.getItem(KEY), null, `getItem must be null for ${JSON.stringify(blank)}`)
  }
})

check('a failed write (quota / denied) never throws — typing must not break', () => {
  const real = globalThis.localStorage
  globalThis.localStorage = {
    getItem: () => { throw new Error('SecurityError') },
    setItem: () => { throw new Error('QuotaExceededError') },
    removeItem: () => { throw new Error('SecurityError') },
  }
  try {
    storage.saveHeroDraft('x')
    assert.equal(storage.loadHeroDraft(), '')
  } finally {
    globalThis.localStorage = real
  }
})

// ── ④ legacy key adopted once, then retired (single carrier) ────────────────────
check('pre-§2 key is read once and retired — one hero-draft key at rest', () => {
  localStorage.clear()
  localStorage.setItem(LEGACY_KEY, 'DRAFT_from_before_the_upgrade')
  assert.equal(storage.loadHeroDraft(), 'DRAFT_from_before_the_upgrade', 'old draft is not lost')
  assert.equal(localStorage.getItem(KEY), 'DRAFT_from_before_the_upgrade', 're-keyed under the new key')
  assert.equal(localStorage.getItem(LEGACY_KEY), null, 'legacy key retired — no second live carrier')
  assert.deepEqual(localStorage.keys(), [KEY])
})

check('an empty legacy value is dropped without creating the new key', () => {
  localStorage.clear()
  localStorage.setItem(LEGACY_KEY, '   ')
  assert.equal(storage.loadHeroDraft(), '')
  assert.deepEqual(localStorage.keys(), [])
})

// ── ⑤ cadence: trailing debounce + 5000 ms max wait, driven from the real bodies ─
const { transformSync } = await import('esbuild')

/** Slice `const <name> = useCallback(<params>) => { ... }` out of the page, brace-matched. */
function grabCallback(src, name) {
  const start = src.indexOf(`const ${name} = useCallback(`)
  assert.ok(start > 0, `${name} not found in NewTaskPage.tsx`)
  const arrow = src.indexOf('=> {', start)
  assert.ok(arrow > 0, `${name}: no arrow body`)
  let depth = 0
  let end = -1
  for (let i = arrow + 3; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) { end = i + 1; break }
    }
  }
  assert.ok(end > 0, `${name}: unbalanced body`)
  // The slice stops at the arrow body's closing brace; `useCallback(` is still open.
  return src.slice(start, end) + ', [])'
}

const cadenceSrc = [
  grabCallback(ntpSrc, 'flushHeroDraft'),
  grabCallback(ntpSrc, 'scheduleHeroDraft'),
  grabCallback(ntpSrc, 'clearHeroDraft'),
].join('\n')

const consts = {
  debounce: Number(/HERO_DRAFT_DEBOUNCE_MS = (\d+)/.exec(ntpSrc)?.[1]),
  maxWait: Number(/HERO_DRAFT_MAX_WAIT_MS = (\d+)/.exec(ntpSrc)?.[1]),
}

/** Fake clock harness around the page's real bodies. `Date` is injected so the
 *  extracted `Date.now()` reads the fake clock, not wall time. */
function makeHarness(clock, extraBody = '') {
  const harness = `
    const useCallback = (fn) => fn
    const HERO_DRAFT_DEBOUNCE_MS = ${consts.debounce}
    const HERO_DRAFT_MAX_WAIT_MS = ${consts.maxWait}
    const heroDraftPendingRef = { current: null }
    const heroDraftTimerRef = { current: null }
    const heroDraftLastSaveAtRef = { current: 0 }
    const heroDraftClearedRef = { current: false }
    const saves = []
    const saveHeroDraft = (t) => { saves.push({ at: Date.now(), text: t }) }
    ${extraBody}
    ${cadenceSrc}
    module.exports = { scheduleHeroDraft, flushHeroDraft, clearHeroDraft, saves,
      pending: heroDraftPendingRef, timer: heroDraftTimerRef, lastSave: heroDraftLastSaveAtRef,
      cleared: heroDraftClearedRef }
  `
  const js = transformSync(harness, { loader: 'ts', format: 'cjs', target: 'node20' }).code
  const moduleObj = { exports: {} }
  new Function('module', 'exports', 'Date', js)(
    moduleObj,
    moduleObj.exports,
    { now: () => clock.now() },
  )
  return moduleObj.exports
}

/** Deterministic fake timers: run(fn) advances ms and fires every due timer in order. */
function withFakeClock(run) {
  const timers = new Map()
  let now = 100000
  let seq = 1
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const savedWindow = globalThis.window
  globalThis.window = {
    setTimeout(fn, ms) { const id = seq++; timers.set(id, { fn, at: now + ms }); return id },
    clearTimeout(id) { timers.delete(id) },
  }
  const clock = {
    advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)
        if (!due.length) break
        const [id, t] = due[0]
        timers.delete(id)
        now = t.at
        t.fn()
      }
      now = target
    },
    now: () => now,
  }
  try {
    return run(clock)
  } finally {
    globalThis.window = savedWindow
    globalThis.setTimeout = realSet
    globalThis.clearTimeout = realClear
  }
}

check('cadence constants are a trailing debounce bounded by a 5000 ms max wait', () => {
  assert.equal(consts.maxWait, 5000, 'max wait must be 5000 ms (§1 cadence)')
  assert.ok(consts.debounce > 0 && consts.debounce < consts.maxWait, `debounce ${consts.debounce} must be < max wait`)
})

check('a single keystroke is written on the trailing edge (not synchronously)', () => {
  withFakeClock((clock) => {
    const h = makeHarness(clock)
    h.lastSave.current = clock.now()
    h.scheduleHeroDraft('D')
    assert.deepEqual(h.saves, [], 'nothing written on the keystroke itself')
    clock.advance(consts.debounce - 1)
    assert.deepEqual(h.saves, [], 'still debouncing')
    clock.advance(1)
    assert.equal(h.saves.length, 1, 'one trailing write')
    assert.equal(h.saves[0].text, 'D')
    assert.equal(h.pending.current, null, 'pending cleared after the flush')
  })
})

check('continuous typing past the max wait lands a write with the LATEST text', () => {
  withFakeClock((clock) => {
    const h = makeHarness(clock)
    h.lastSave.current = clock.now()
    const typed = []
    const scheduleLog = []
    // 100 ms per keystroke for 6 s — a plain trailing debounce would still be armed,
    // never fired, exactly the §1 defect cloned onto the hero draft.
    for (let i = 0; i < 60; i++) {
      const text = `DRAFT_A_hero_${i}`
      typed.push(text)
      scheduleLog.push({ at: clock.now(), text })
      h.scheduleHeroDraft(text)
      clock.advance(100)
    }
    assert.ok(h.saves.length >= 1, `max wait must force a save while typing continues (saves=${h.saves.length})`)
    const newestBefore = [...scheduleLog].reverse().find((e) => e.at <= h.saves[0].at)
    assert.equal(
      h.saves[0].text,
      newestBefore.text,
      `first save carries the newest pending text (got ${JSON.stringify(h.saves[0].text)}, expected ${JSON.stringify(newestBefore.text)})`,
    )
    assert.ok(h.saves[0].at - h.lastSave.current <= consts.maxWait, 'never more than one max-wait behind')
    // And the newest text survives to the end of the stream.
    h.flushHeroDraft()
    assert.equal(h.saves[h.saves.length - 1].text, typed[typed.length - 1], 'the final flush carries the newest text')
  })
})

check('clearing the draft removes the key and drops any armed write', () => {
  withFakeClock((clock) => {
    const h = makeHarness(clock)
    h.lastSave.current = clock.now()
    h.scheduleHeroDraft('DRAFT_to_be_sent')
    h.clearHeroDraft()
    assert.equal(h.saves.length, 1, 'the consumed draft is written exactly once')
    assert.equal(h.saves[0].text, '', "clear writes the empty value (saveHeroDraft('') → removeItem)")
    clock.advance(consts.maxWait * 2)
    assert.equal(h.saves.length, 1, 'no stale write resurrects the consumed draft')
  })
})

check('clearHeroDraft latches the cleared ref so a stale flush cannot resurrect the draft until new typing', () => {
  withFakeClock((clock) => {
    const h = makeHarness(clock)
    h.lastSave.current = clock.now()
    h.scheduleHeroDraft('DRAFT_to_be_sent')
    h.clearHeroDraft()
    assert.equal(h.cleared.current, true, 'clearHeroDraft latches heroDraftClearedRef true')
    const before = h.saves.length
    // A stale pending value + direct flush (e.g. a late cleanup/effect) must not
    // write the consumed draft back while the latch is held.
    h.pending.current = 'STALE_sent_draft'
    h.flushHeroDraft()
    assert.equal(h.saves.length, before, 'flushHeroDraft is a no-op while the cleared latch is set')
    assert.equal(h.pending.current, 'STALE_sent_draft', 'the stale pending value is left untouched while latched')
    // Once the rollback path releases the latch, new typing schedules normally.
    h.cleared.current = false
    h.pending.current = null
    h.lastSave.current = clock.now()
    h.scheduleHeroDraft('typed after failure')
    clock.advance(consts.debounce)
    assert.equal(h.saves[h.saves.length - 1].text, 'typed after failure', 'new typing persists once the latch is released')
  })
})

check('after clearHeroDraft() whitespace typing keeps the latch, real typing unlatches and persists on the trailing edge', () => {
  withFakeClock((clock) => {
    const h = makeHarness(clock)
    h.lastSave.current = clock.now()
    h.scheduleHeroDraft('DRAFT_to_be_sent')
    h.clearHeroDraft()
    assert.equal(h.cleared.current, true, 'clearHeroDraft latches heroDraftClearedRef true')
    const before = h.saves.length
    // (a) whitespace-only typing must not release the latch nor resurrect a draft.
    h.scheduleHeroDraft('   ')
    assert.equal(h.cleared.current, true, 'whitespace-only input keeps the cleared latch set')
    clock.advance(consts.debounce)
    assert.equal(h.saves.length, before, 'whitespace-only input does not write a draft after clear')
    // (b) real text typed after the clear unlatches the ref by itself and persists.
    h.scheduleHeroDraft('new draft after clear')
    assert.equal(h.cleared.current, false, 'non-blank text unlatches heroDraftClearedRef on scheduleHeroDraft')
    clock.advance(consts.debounce - 1)
    assert.equal(h.saves.length, before, 'the new draft is still debouncing on the trailing edge')
    clock.advance(1)
    assert.equal(h.saves.length, before + 1, 'the new draft lands one trailing write')
    assert.equal(h.saves[h.saves.length - 1].text, 'new draft after clear', 'the new draft text is persisted')
  })
})

check('MUTATION: deleting the max wait makes the continuous-typing leg save NOTHING', () => {
  const mutated = cadenceSrc.replace(
    /if \(Date\.now\(\) - heroDraftLastSaveAtRef\.current >= HERO_DRAFT_MAX_WAIT_MS\)/,
    'if (false)',
  )
  assert.notEqual(mutated, cadenceSrc, 'max-wait branch found (the leg must stay anchored on it)')
  const js = transformSync(
    `const useCallback = (fn) => fn\nconst HERO_DRAFT_DEBOUNCE_MS = ${consts.debounce}\n` +
      `const HERO_DRAFT_MAX_WAIT_MS = ${consts.maxWait}\n` +
      'const heroDraftPendingRef = { current: null }\nconst heroDraftTimerRef = { current: null }\n' +
      'const heroDraftLastSaveAtRef = { current: 0 }\nconst heroDraftClearedRef = { current: false }\nconst saves = []\n' +
      'const saveHeroDraft = (t) => { saves.push(t) }\n' +
      `${mutated}\nmodule.exports = { scheduleHeroDraft, saves, lastSave: heroDraftLastSaveAtRef }`,
    { loader: 'ts', format: 'cjs', target: 'node20' },
  ).code
  withFakeClock((clock) => {
    const moduleObj = { exports: {} }
    new Function('module', 'exports', 'Date', js)(moduleObj, moduleObj.exports, { now: () => clock.now() })
    const h = moduleObj.exports
    h.lastSave.current = clock.now()
    for (let i = 0; i < 60; i++) {
      h.scheduleHeroDraft(`m${i}`)
      clock.advance(100)
    }
    assert.deepEqual(h.saves, [], 'without the max-wait branch a continuous stream saves NOTHING (the §1 defect)')
  })
})

// ── ⑥ page wiring: one carrier, consumed on send ────────────────────────────────
check('NewTaskPage uses the storage helpers and declares no key of its own', () => {
  assert.match(
    ntpSrc,
    /import \{ loadHeroDraft, saveHeroDraft \} from '\.\.\/state\/storage'/,
    'helpers imported from state/storage',
  )
  // Code only — the doc comment above legitimately names the retired legacy key.
  const code = ntpSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !/^\s*\/\//.test(l))
    .join('\n')
  assert.equal(/HERO_DRAFT_KEY/.test(code), false, 'the page-local HERO_DRAFT_KEY constant is gone')
  assert.equal(/localStorage\.(get|set|remove)Item/.test(code), false, 'the page never touches localStorage directly')
  assert.equal(/['"]fatiao\.\w*\.?draft\.v1['"]/.test(code), false, 'no draft key literal in the page (one owner: storage.ts)')
  assert.equal(/scheduleHeroDraft\(v\)/.test(ntpSrc), true, 'handleTextChange writes through the debounced path')
  assert.equal(
    (ntpSrc.match(/window\.setTimeout/g) || []).length,
    2,
    'exactly two timers on the page: the cadence and the mount retry — no second debounce',
  )
})

// Retired F1c leg 3 (composerDraftRestore.selfcheck.mjs:260-263) re-pinned against the
// §2 carrier: the mount effect must READ the draft through loadHeroDraft() and put it in
// the composer, and it must not clobber text the user already typed.
check('mount restores the saved draft into the composer via loadHeroDraft()', () => {
  const effectIdx = ntpSrc.indexOf('const saved = loadHeroDraft()')
  assert.ok(effectIdx > 0, 'the mount effect reads the draft through the storage helper')
  const snippet = ntpSrc.slice(ntpSrc.lastIndexOf('useEffect', effectIdx), effectIdx + 900)
  assert.match(snippet, /chipInput\.setText\(saved\)/, 'restored text is written into the chip input')
  assert.match(
    snippet,
    /if \(isSendableText\(textRef\.current\)\) \{ done = true; return \}/,
    'an already-typed draft is never overwritten by the restore',
  )
  assert.equal(
    /localStorage\.getItem\(HERO_DRAFT_KEY\)/.test(ntpSrc),
    false,
    'restore no longer reads the page-local key',
  )
})

check('the send path consumes the draft at admission, before `await onSubmit`', () => {
  assert.match(ntpSrc, /clearHeroDraft\(\)[\s\S]{0,400}await onSubmit/, 'clear precedes the send')
  assert.equal(
    /await onSubmit[\s\S]{0,400}clearHeroDraft\(\)/.test(ntpSrc),
    false,
    'never cleared after the turn resolves (that resurrects the draft on a mid-turn kill)',
  )
  assert.match(ntpSrc, /saveHeroDraft\(''\)/, 'clear goes through saveHeroDraft("") → removeItem')
})

// ── ⑦ no regression: the hero draft never becomes a session row ────────────────
check('toPersistedStore still drops a never-sent draft (no ghost sidebar row)', () => {
  localStorage.clear()
  const store = {
    version: 1,
    activeSessionId: 'hero-draft-sid',
    sessions: [{
      id: 'hero-draft-sid', title: 'new task', createdAt: 1, updatedAt: 1,
      messages: [], artifacts: [], sessionDir: null, folderName: null,
      draftAttachments: [{ id: 'a1', name: 'x.png', relPath: 'uploads/x.png', size: 2048 }],
      draftText: 'unsent hero draft',
    }],
  }
  storage.saveSessions(store)
  const parsed = JSON.parse(localStorage.getItem('fatiao.sessions.v1'))
  assert.deepEqual(parsed.sessions, [], 'a never-sent placeholder is NOT persisted as a row')
  assert.equal(parsed.activeSessionId, null, 'and it cannot become the active session')
})

check('the attach flow still creates the session only after the upload resolves', () => {
  const attachIdx = ntpSrc.indexOf('const handleAttachUnlocked')
  const body = ntpSrc.slice(attachIdx, ntpSrc.indexOf('const handleAttach = useCallback', attachIdx))
  const uploadIdx = body.indexOf('await upload(')
  const createIdx = body.indexOf("type: 'session/create'")
  assert.ok(uploadIdx > -1 && createIdx > uploadIdx, 'session/create stays AFTER the upload')
  // And the hero draft is not written onto the store unless a row already exists.
  assert.match(ntpSrc, /const sid = store\.activeSessionId \?\? pendingDraftSid\n\s*if \(!sid\) return/)
})

// ── summary ────────────────────────────────────────────────────────────────────
console.log('')
if (failures.length) {
  console.error(`heroDraftPersist.selfcheck: ${passed} passed, ${failures.length} FAILED`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log(`heroDraftPersist.selfcheck: OK (${passed} checks)`)
