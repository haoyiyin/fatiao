#!/usr/bin/env node
/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/draftHistory.selfcheck.mjs
 *
 * Pure undo/redo history for artifact draft editors:
 *  - continuous typing within COALESCE_MS (900) = one undo step
 *  - a 901ms gap, or a 'structural' push, always starts a new step
 *  - MAX_STEPS (50) cap evicts the oldest step
 */
import {
  COALESCE_MS,
  MAX_STEPS,
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
} from './draftHistory.ts'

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

eq(COALESCE_MS, 900, 'COALESCE_MS is 900')
eq(MAX_STEPS, 50, 'MAX_STEPS is 50')

// (a) continuous typing within 900ms = ONE step
{
  let s = createHistory('')
  const t0 = 1000
  for (let i = 1; i <= 20; i++) {
    s = pushHistory(s, 'x'.repeat(i), 'text', t0 + i * 50)
  }
  eq(s.current, 'x'.repeat(20), 'a: current holds the 20th keystroke')
  eq(s.past.length, 1, 'a: 20 keystrokes at 50ms -> 1 past entry')
  ok(canUndo(s), 'a: canUndo after burst')
  const u = undoHistory(s)
  ok(u !== null, 'a: undo returns a state')
  eq(u.current, '', 'a: one undo returns the initial state')
  eq(u.past.length, 0, 'a: past drained')
  ok(!canUndo(u), 'a: single Ctrl+Z was enough')
  ok(!canRedo(s), 'a: nothing to redo before undoing')
  ok(canRedo(u), 'a: redo available right after undo')
}

// (b) a 901ms gap starts a NEW step
{
  let s = createHistory('')
  s = pushHistory(s, 'a', 'text', 1000)
  s = pushHistory(s, 'ab', 'text', 1901)
  eq(s.past.length, 2, 'b: gap of 901ms -> 2 past entries')
  const u1 = undoHistory(s)
  eq(u1.current, 'a', 'b: first undo lands on the previous step')
  const u2 = undoHistory(u1)
  eq(u2.current, '', 'b: second undo reaches the initial state')
  ok(!canUndo(u2), 'b: no third undo')
}

// (c) exactly 900ms still coalesces (boundary)
{
  let s = createHistory('')
  s = pushHistory(s, 'a', 'text', 1000)
  s = pushHistory(s, 'ab', 'text', 1000 + COALESCE_MS)
  eq(s.past.length, 1, 'c: gap of exactly COALESCE_MS still coalesces')
  eq(s.lastPushAtMs, 1900, 'c: coalescing window slides to the new push')
  eq(undoHistory(s).current, '', 'c: one undo returns the initial state')
}

// (d) 'structural' never coalesces, even at a 0ms gap
{
  let s = createHistory('')
  s = pushHistory(s, 'A', 'structural', 5000)
  s = pushHistory(s, 'B', 'structural', 5000)
  eq(s.past.length, 2, 'd: two structural pushes at 0ms -> 2 steps')
  const u1 = undoHistory(s)
  eq(u1.current, 'A', 'd: first undo -> A')
  eq(undoHistory(u1).current, '', 'd: second undo -> initial')
}

// (e) structural after a text burst starts its own step, does not swallow the burst
{
  let s = createHistory('')
  s = pushHistory(s, 'h', 'text', 100)
  s = pushHistory(s, 'he', 'text', 200)
  s = pushHistory(s, 'hel', 'text', 300)
  s = pushHistory(s, 'hel!', 'structural', 400)
  eq(s.past.length, 2, 'e: 3-char burst + structural -> 2 steps')
  const u1 = undoHistory(s)
  eq(u1.current, 'hel', 'e: undo of structural restores the burst, not ""')
  eq(undoHistory(u1).current, '', 'e: second undo restores the initial state')
}

// (f) undo then redo round-trips content exactly (generic object payload)
{
  const draft0 = { blocks: [{ id: 'b1', text: 'one' }], title: 'T0' }
  const draft1 = { blocks: [{ id: 'b1', text: 'one' }, { id: 'b2', text: 'two' }], title: 'T1' }
  let s = createHistory(draft0)
  s = pushHistory(s, draft1, 'structural', 10)
  const u = undoHistory(s)
  ok(u !== null && u.current === draft0, 'f: undo restores the object by identity')
  const r = redoHistory(u)
  ok(r !== null && r.current === draft1, 'f: redo restores the object by identity')
  ok(r !== null && r.past.length === 1, 'f: redo pushes current back onto past')
  ok(r !== null && !canRedo(r), 'f: future drained after redo')
}

// (g) a push after undo clears future
{
  let s = createHistory('')
  s = pushHistory(s, 'a', 'structural', 1)
  s = pushHistory(s, 'ab', 'structural', 2)
  const u = undoHistory(s)
  ok(canRedo(u), 'g: redo available after undo')
  const p = pushHistory(u, 'aX', 'structural', 3)
  ok(!canRedo(p), 'g: push after undo clears future')
  eq(p.future.length, 0, 'g: future array emptied')
  eq(p.current, 'aX', 'g: pushed content wins')
}

// (h) undo/redo at the boundary return null and leave state intact
{
  const fresh = createHistory('only')
  ok(undoHistory(fresh) === null, 'h: undo on empty past -> null')
  ok(redoHistory(fresh) === null, 'h: redo on empty future -> null')
  ok(!canUndo(fresh) && !canRedo(fresh), 'h: canUndo/canRedo false on fresh state')
  const snap = JSON.stringify(fresh)
  undoHistory(fresh)
  redoHistory(fresh)
  eq(JSON.stringify(fresh), snap, 'h: failed undo/redo did not mutate the input')

  let s = createHistory('')
  s = pushHistory(s, 'a', 'structural', 1)
  s = undoHistory(s)
  ok(!canUndo(s), 'h: drained past -> undo returns null')
  ok(undoHistory(s) === null, 'h: undo at bottom -> null')
}

// (i) the 50-step cap evicts the oldest
{
  let s = createHistory(0)
  for (let i = 1; i <= 60; i++) {
    s = pushHistory(s, i, 'structural', i * 1000)
  }
  eq(s.past.length, MAX_STEPS, 'i: past capped at MAX_STEPS')
  let undos = 0
  let cur = s
  for (;;) {
    const next = undoHistory(cur)
    if (next === null) break
    cur = next
    undos++
    if (undos > 200) break
  }
  eq(undos, 50, 'i: exactly 50 undos available after 60 structural pushes')
  ok(undoHistory(cur) === null, 'i: 51st undo returns null')
  eq(cur.current, 10, 'i: oldest retained step is the 10th state (0..9 evicted)')
}

// (j) generic content type with objects — whole-draft payloads
{
  const d0 = { blocks: ['a'] }
  const d1 = { blocks: ['a', 'b'] }
  const d2 = { blocks: ['a', 'b', 'c'] }
  let s = createHistory(d0)
  s = pushHistory(s, d1, 'text', 0)
  s = pushHistory(s, d2, 'text', 100)
  eq(s.past.length, 1, 'j: object drafts coalesce like strings')
  eq(undoHistory(s).current.blocks.join(''), 'a', 'j: undo works on object payloads')
}

// (k) after undo, a push within 900ms does NOT coalesce into the pre-undo entry
{
  let s = createHistory('')
  s = pushHistory(s, 'a', 'text', 1000)
  s = pushHistory(s, 'ab', 'text', 1500) // coalesced into step 1
  eq(s.past.length, 1, 'k: burst is 1 step')
  const u = undoHistory(s)
  eq(u.current, '', 'k: undo lands on the initial state')
  const p = pushHistory(u, 'z', 'text', 1500 + 100) // only 100ms after the last push
  eq(p.past.length, 1, 'k: post-undo push did not coalesce into the pre-undo step')
  eq(p.current, 'z', 'k: post-undo push is current')
  const back = undoHistory(p)
  eq(back.current, '', 'k: undo after post-undo push returns to the initial state, not "ab"')
}

console.log(`\ndraftHistory.selfcheck: ${pass} passed, ${fail} failed (${pass + fail} assertions)`)
if (fail > 0) process.exit(1)
console.log('draftHistory.selfcheck: all passed')
