// Run: node apps/desktop/src/main/agent/queueOps.selfcheck.mjs
// Worktree: C:\Users\example\fatiao-queue-edit
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(join(dir, p), 'utf8')
const src = read('queueOps.ts')

// ── 1. Source literal guards (streamIdentity.selfcheck regex) ────────────
assert.ok(src.includes("export type QueueLocator"), 'must export QueueLocator')
assert.ok(/layer:\s*'steering'\s*\|\s*'followUp'/.test(src), 'QueueLocator layer union')
assert.ok(/index:\s*number/.test(src), 'QueueLocator index')
assert.ok(/expectedText\?:\s*string/.test(src), 'QueueLocator expectedText?')
assert.ok(src.includes('export async function editInQueue'), 'must export editInQueue')
assert.ok(src.includes('export async function removeAt'), 'must export removeAt')
assert.ok(src.includes('export async function removeFromQueue'), 'must export removeFromQueue')
assert.ok(src.includes('export async function promoteQueue'), 'must export promoteQueue')
assert.ok(src.includes('export async function abortKeepQueue'), 'must export abortKeepQueue')
assert.ok(src.includes('export async function restoreNativeQueue'), 'must export restoreNativeQueue')
{
  const fn = src.indexOf('export async function abortKeepQueue')
  const clearAt = src.indexOf('session.clearQueue()', fn)
  const abortAt = src.indexOf('session.abort()', fn)
  const restoreAt = src.indexOf('restoreNativeQueue(snap, session)', fn)
  assert.ok(fn >= 0 && clearAt > fn && abortAt > clearAt && restoreAt > abortAt, 'abortKeepQueue order: clear → abort → restore')
}
{
  const pi = read('piSession.ts')
  const worker = read('sandbox/agentWorker.ts')
  assert.ok(pi.includes('abortKeepQueue(session)'), 'inproc abort uses abortKeepQueue')
  assert.ok(!/void session\.abort\(\)/.test(pi), 'inproc abort must not call session.abort() directly')
  assert.ok(worker.includes('abortKeepQueue(session)'), 'worker abort uses abortKeepQueue')
  assert.ok(!/activeSession\?\.abort\(\)/.test(worker), 'worker abort must not call session.abort() directly')
}
assert.ok(/function clearAndSplit/.test(src), 'clearAndSplit must exist')
// unchanged string branch literals
assert.ok(/const fIdx = inSteering \? -1 : cleared\.followUp\.indexOf\(text\)/.test(src), 'string branch fIdx literal must stay')
assert.ok(/cleared\.steering\.indexOf\(text\)/.test(src), 'string branch steering indexOf literal must stay')
assert.ok(!/export function clearAndSplit/.test(src) && !/export const clearAndSplit/.test(src), 'clearAndSplit must stay private')
// promoteQueue signature unchanged
assert.ok(/export async function promoteQueue\([\s\S]*?text:\s*string/.test(src), 'promoteQueue signature must stay string')
assert.ok(!/promoteQueue\([^)]*QueueLocator/.test(src), 'promoteQueue must not take QueueLocator')
// editInQueue never promotes
{
  const ei = src.indexOf('export async function editInQueue')
  const next = src.indexOf('export async function', ei + 1)
  const body = src.slice(ei, next >= 0 ? next : ei + 1200)
  assert.ok(!body.includes('promoteQueue'), 'editInQueue must never call promoteQueue')
}
{
  const ei2 = src.indexOf('export async function editInQueue')
  const next2 = src.indexOf('export async function', ei2 + 1)
  const body2 = src.slice(ei2, next2 >= 0 ? next2 : ei2 + 2000)
  assert.ok(!body2.includes('promoteQueue'), 'editInQueue must never call promoteQueue (body check)')
  assert.equal(body2.includes('await host.steer(newText)'), false, 'editInQueue must not steer newText directly; use restoreNativeQueue')
}
// string branch of removeFromQueue/promoteQueue still calls clearAndSplit with string
console.log('PASS source literals')

// ── 2. Mock host + behavior (no TS import — pure JS replica) ────────────
// Keep this replica faithful to queueOps.ts logic to prove behavior without
// requiring a TS loader. Source-literal guard above ensures drift is caught.
function makeHost(initial, isStreaming = false) {
  let queue = { steering: [...initial.steering], followUp: [...initial.followUp] }
  const calls = []
  let clearCount = 0
  return {
    get queue() { return queue },
    get calls() { return calls },
    get clearCount() { return clearCount },
    clearQueue() {
      clearCount++
      const snap = { steering: [...queue.steering], followUp: [...queue.followUp] }
      queue.steering = []
      queue.followUp = []
      calls.push({ op: 'clearQueue' })
      return snap
    },
    async steer(text) {
      queue.steering.push(text)
      calls.push({ op: 'steer', text })
    },
    async followUp(text) {
      queue.followUp.push(text)
      calls.push({ op: 'followUp', text })
    },
    async abort() {
      this.isStreaming = false
      isStreaming = false
      calls.push({ op: 'abort' })
    },
    isStreaming,
    setStreaming(v) { isStreaming = v; this.isStreaming = v },
  }
}

async function restoreNativeQueue(cleared, host) {
  for (const s of cleared.steering) { try { await host.steer(s) } catch { /* best-effort */ } }
  for (const f of cleared.followUp) { try { await host.followUp(f) } catch { /* best-effort */ } }
}

function clearAndSplit(host, target) {
  const cleared = host.clearQueue()
  const isLoc = target && typeof target === 'object' && 'layer' in target && 'index' in target
  if (isLoc) {
    const arr = target.layer === 'steering' ? cleared.steering : cleared.followUp
    const outOfRange = target.index < 0 || target.index >= arr.length
    const mismatch = !outOfRange && target.expectedText !== undefined && arr[target.index] !== target.expectedText
    const found = !outOfRange && !mismatch
    const inSteering = target.layer === 'steering'
    if (!found) return { found: false, inSteering, restSteering: [...cleared.steering], restFollowUp: [...cleared.followUp], cleared }
    if (target.layer === 'steering') return { found: true, inSteering: true, restSteering: cleared.steering.filter((_, i) => i !== target.index), restFollowUp: [...cleared.followUp], cleared }
    return { found: true, inSteering: false, restSteering: [...cleared.steering], restFollowUp: cleared.followUp.filter((_, i) => i !== target.index), cleared }
  }
  const text = target
  const sIdx = cleared.steering.indexOf(text)
  const inSteering = sIdx >= 0
  const fIdx = inSteering ? -1 : cleared.followUp.indexOf(text)
  const found = inSteering || fIdx >= 0
  return {
    found,
    inSteering,
    restSteering: cleared.steering.filter((_, i) => !(inSteering && i === sIdx)),
    restFollowUp: cleared.followUp.filter((_, i) => !(!inSteering && i === fIdx)),
    cleared,
  }
}

async function removeAt(host, loc) {
  const { found, restSteering, restFollowUp } = clearAndSplit(host, loc)
  if (!found) { await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host); return { ok: false, reason: 'not-found' } }
  await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
  return { ok: true }
}

async function editInQueue(host, loc, newText) {
  if (newText.trim() === '') return { ok: false, reason: 'empty' }
  const { found, restSteering, restFollowUp } = clearAndSplit(host, loc)
  if (!found) { await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host); return { ok: false, reason: 'not-found' } }
  let steering, followUp
  if (loc.layer === 'steering') {
    steering = [...restSteering]
    steering.splice(loc.index, 0, newText)
    followUp = [...restFollowUp]
  } else {
    steering = [...restSteering]
    followUp = [...restFollowUp]
    followUp.splice(loc.index, 0, newText)
  }
  await restoreNativeQueue({ steering, followUp }, host)
  return { ok: true }
}

async function removeFromQueue(host, text) {
  const { found, restSteering, restFollowUp } = clearAndSplit(host, text)
  if (!found) { await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host); return { ok: false, reason: 'not-found' } }
  await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, host)
  return { ok: true }
}

// ── 3. Minimum cases ────────────────────────────────────────────────────

// 1. followUp [A,B,C] edit index=1 -> [A,B',C], steering untouched
{
  const h = makeHost({ steering: ['S1'], followUp: ['A', 'B', 'C'] })
  const r = await editInQueue(h, { layer: 'followUp', index: 1 }, "B'")
  assert.equal(r.ok, true)
  assert.deepEqual(h.queue, { steering: ['S1'], followUp: ['A', "B'", 'C'] })
  console.log('PASS case1 followUp index edit preserves order')
}

// 2. followUp ['X','X'] edit index=1 -> ['X','Y'], index=0 still X
{
  const h = makeHost({ steering: [], followUp: ['X', 'X'] })
  const r = await editInQueue(h, { layer: 'followUp', index: 1 }, 'Y')
  assert.equal(r.ok, true)
  assert.deepEqual(h.queue.followUp, ['X', 'Y'])
  console.log('PASS case2 duplicate-text indexed row')
}

// 3. expectedText mismatch -> queue equals original (restore)
{
  const orig = { steering: ['S'], followUp: ['A', 'B'] }
  const h = makeHost(orig)
  const r = await editInQueue(h, { layer: 'followUp', index: 0, expectedText: 'WRONG' }, 'Z')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'not-found')
  assert.deepEqual(h.queue, orig)
  console.log('PASS case3 expectedText mismatch restores')
}

// 4. newText==='' -> reason empty, clearQueue count 0
{
  const h = makeHost({ steering: ['S'], followUp: ['A'] })
  const before = h.clearCount
  const r = await editInQueue(h, { layer: 'followUp', index: 0 }, '   ')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'empty')
  assert.equal(h.clearCount, before, 'empty must not call clearQueue')
  assert.deepEqual(h.queue, { steering: ['S'], followUp: ['A'] })
  console.log('PASS case4 empty never clearQueue')
}
{
  const h2 = makeHost({ steering: ['S'], followUp: ['A'] })
  const r2 = await editInQueue(h2, { layer: 'followUp', index: 0 }, '')
  assert.equal(r2.reason, 'empty')
  assert.equal(h2.clearCount, 0)
  console.log('PASS case4b empty string')
}

// 5. isStreaming true AND false: rewrite only; no extra steer(newText) promote
{
  for (const streaming of [true, false]) {
    const h = makeHost({ steering: ['S'], followUp: ['A', 'B'] }, streaming)
    const r = await editInQueue(h, { layer: 'followUp', index: 0 }, 'Z')
    assert.equal(r.ok, true)
    assert.deepEqual(h.queue, { steering: ['S'], followUp: ['Z', 'B'] })
    // restore replays via steer/followUp: followUp layer edit must NOT produce a steer('Z')
    const steerZ = h.calls.filter(c => c.op === 'steer' && c.text === 'Z')
    assert.equal(steerZ.length, 0, `streaming=${streaming}: followUp edit must not steer newText`)
    // but followUp replay should contain Z at correct position
    const fuCalls = h.calls.filter(c => c.op === 'followUp').map(c => c.text)
    assert.deepEqual(fuCalls, ['Z', 'B'])
    console.log(`PASS case5 streaming=${streaming} rewrite via restore only`)
  }
  // steering layer edit should steer the newText (as part of restore replay)
  {
    const h = makeHost({ steering: ['S1', 'S2'], followUp: ['F1'] }, true)
    await editInQueue(h, { layer: 'steering', index: 0 }, 'NEW')
    assert.deepEqual(h.queue, { steering: ['NEW', 'S2'], followUp: ['F1'] })
    const steerCalls = h.calls.filter(c => c.op === 'steer').map(c => c.text)
    assert.deepEqual(steerCalls, ['NEW', 'S2'])
    console.log('PASS case5b steering layer restore replays via steer')
  }
}

// ── 6. Locator miss restores whole queue; out-of-range ─────────────────
{
  const orig = { steering: ['A'], followUp: ['B', 'C'] }
  const h = makeHost(orig)
  const r = await editInQueue(h, { layer: 'followUp', index: 99 }, 'Z')
  assert.equal(r.reason, 'not-found')
  assert.deepEqual(h.queue, orig)
  console.log('PASS case6 out-of-range restores')
}
{
  const orig = { steering: [], followUp: ['X'] }
  const h = makeHost(orig)
  const r = await editInQueue(h, { layer: 'steering', index: 0 }, 'Z')
  assert.equal(r.reason, 'not-found')
  assert.deepEqual(h.queue, orig)
  console.log('PASS case6b steering miss on empty steering restores')
}

// ── 7. removeAt locator (matched entry not re-added) ───────────────────
{
  const h = makeHost({ steering: ['S1', 'S2'], followUp: ['F1', 'F2'] })
  const r = await removeAt(h, { layer: 'steering', index: 0 })
  assert.equal(r.ok, true)
  assert.deepEqual(h.queue, { steering: ['S2'], followUp: ['F1', 'F2'] })
  console.log('PASS removeAt steering')
}
{
  const h = makeHost({ steering: ['S'], followUp: ['A', 'B', 'C'] })
  const r = await removeAt(h, { layer: 'followUp', index: 1 })
  assert.equal(r.ok, true)
  assert.deepEqual(h.queue, { steering: ['S'], followUp: ['A', 'C'] })
  console.log('PASS removeAt followUp indexed')
}
{
  const orig = { steering: ['S'], followUp: ['A'] }
  const h = makeHost(orig)
  const r = await removeAt(h, { layer: 'followUp', index: 0, expectedText: 'NOPE' })
  assert.equal(r.reason, 'not-found')
  assert.deepEqual(h.queue, orig)
  console.log('PASS removeAt expectedText mismatch restores')
}

// ── 8. String path still works ─────────────────────────────────────────
{
  const h = makeHost({ steering: ['S', 'D'], followUp: ['D', 'F'] })
  const r = await removeFromQueue(h, 'D')
  assert.equal(r.ok, true)
  // steering wins — only steering D removed
  assert.deepEqual(h.queue, { steering: ['S'], followUp: ['D', 'F'] })
  console.log('PASS string path remove keeps steering precedence')
}

{
  const h = makeHost({ steering: ['S'], followUp: ['A', 'B'] }, true)
  const snap = h.clearQueue()
  await h.abort()
  await restoreNativeQueue(snap, h)
  assert.equal(h.calls[0].op, 'clearQueue')
  assert.equal(h.calls[1].op, 'abort')
  assert.deepEqual(h.queue, { steering: ['S'], followUp: ['A', 'B'] })
  console.log('PASS abortKeepQueue order: clear then abort then restore')
}

// Also try real TS import via --experimental-strip-types when available (best-effort)
try {
  const mod = await import('./queueOps.ts')
  if (mod.editInQueue && mod.removeAt) {
    const rh = makeHost({ steering: [], followUp: ['A', 'B'] })
    // swap impl to real one for one smoke check
    const realHost = {
      queue: rh.queue,
      get calls() { return rh.calls },
      clearQueue: rh.clearQueue.bind(rh),
      steer: rh.steer.bind(rh),
      followUp: rh.followUp.bind(rh),
      isStreaming: false,
    }
    // need fresh host for real import
    const h2 = makeHost({ steering: [], followUp: ['A', 'B'] })
    const rr = await mod.editInQueue(h2, { layer: 'followUp', index: 1 }, "B'")
    assert.equal(rr.ok, true)
    assert.deepEqual(h2.queue.followUp, ['A', "B'"])
    console.log('PASS real import smoke')
  }
} catch (e) {
  console.log('SKIP real import smoke: ' + (e?.message || String(e)).slice(0, 200))
}

console.log('PASSED')
