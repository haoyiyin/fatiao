import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(resolve(__dirname, 'agentIpc.ts'), 'utf8')
function assert(cond, msg) {
  if (!cond) { console.error('FAIL: ' + msg); process.exit(1) }
  console.log('PASS: ' + msg)
}

// ── source assertions ──
assert(src.includes('const submitChains = new Map<string, Promise<void>>()'), 'submitChains map exists')

// submitGoal awaits prev and registers chain
assert(/const prev = submitChains\.get\(sessionId\)/.test(src), 'submitGoal gets prev chain')
assert(/if \(prev\) await prev/.test(src) || /if \(prev\)\s*\n?\s*await prev/.test(src), 'submitGoal awaits prev')
assert(src.includes('submitChains.set(sessionId, chain)'), 'submitGoal registers chain')

// onRunBegun passed to executeGoal
assert(src.includes('onRunBegun?: () => void'), 'executeGoal has onRunBegun param')
assert(src.includes('executeGoal(sessionId, goalStr, steps, modelOverride, permissionMode, editLastUser, attachments, skillPaths, release, callerSlug, attended, hiddenUserTurn, runBotId)'), 'submitGoal passes skillPaths, permissionMode, release as onRunBegun, callerSlug, attended and hiddenUserTurn')
assert(/executeGoal\(sessionId, item\.goal,[\s\S]*?item\.callerSlug[\s\S]*?\)/.test(src), 'the queued drain forwards callerSlug too')

// executeGoal invokes only after successful beginRun and not on E_SESSION_RUNNING
// check: beginRun null return is before onRunBegun call
const egIdx = src.indexOf('async function executeGoal')
const beginRunIdx = src.indexOf('runRegistry.beginRun', egIdx)
const onRunBegunIdx = src.indexOf('if (onRunBegun) onRunBegun()', egIdx)
const eRunningIdx = src.indexOf("fatiaoCode: 'E_SESSION_RUNNING'", egIdx)
assert(beginRunIdx !== -1 && onRunBegunIdx !== -1 && beginRunIdx < onRunBegunIdx, 'onRunBegun after beginRun')
assert(eRunningIdx < onRunBegunIdx, 'onRunBegun not reached on E_SESSION_RUNNING (early return before it)')
// ensure the null-handle return is between beginRun and onRunBegun
assert(eRunningIdx > beginRunIdx && eRunningIdx < onRunBegunIdx, 'E_SESSION_RUNNING return between beginRun and onRunBegun')

// tryDrainQueue returns when chain pending
assert(src.includes('if (submitChains.has(sessionId)) return'), 'tryDrainQueue returns when chain pending')
assert(src.includes('const skipDrain = new Set<string>()'), 'skipDrain set exists')
assert(src.includes('if (skipDrain.has(sessionId)) return'), 'tryDrainQueue returns after Stop')
assert(src.includes('skipDrain.add(sessionId)'), 'cancel marks skipDrain')
assert(src.includes('skipDrain.delete(sessionId)'), 'new send clears skipDrain')
// must be before drainingSessions.add
const tdIdx = src.indexOf('async function tryDrainQueue')
const chainGuardIdx = src.indexOf('if (submitChains.has(sessionId)) return', tdIdx)
const drainAddIdx = src.indexOf('drainingSessions.add(sessionId)', tdIdx)
assert(chainGuardIdx < drainAddIdx, 'chain guard before drainingSessions.add')

// chain deleted before tail drain — order in submitGoal finally block
// finally: release(), delete, await tryDrainQueue
const submitGoalIdx = src.indexOf('async function submitGoal')
const finallyIdx = src.indexOf('} finally {', submitGoalIdx)
const deleteIdx = src.indexOf('submitChains.delete(sessionId)', finallyIdx)
const tailDrainIdx = src.indexOf('await tryDrainQueue(sessionId)', finallyIdx)
assert(deleteIdx !== -1 && tailDrainIdx !== -1 && deleteIdx < tailDrainIdx, 'chain deleted before tail drain')

// kickoff-window hold: a follow-up landing before the worker's session.prompt
// starts ('no-session' / 'idle' / 'no-worker' while the run is live) must be
// held and retried on a wall-clock budget so it lands in the native queue
// instead of the outer FIFO (QA10 W2-A; pure policy in agent/kickoffHold.ts).
assert(src.includes('shouldKeepWaitingKickoff({'), 'kickoff retry gated on the pure hold policy (live run + retryable reason + deadline)')
assert(src.includes('kickoffBackoffMs(kickoffAttempt)'), 'kickoff retry budget is wall-clock, not a fixed 12 ticks')
assert(!src.includes('attempt < 12; attempt++'), 'the old fixed 12-attempt budget is gone')
assert(src.includes('sandboxFollowUp(sessionId, text)'), 'sandboxFollowUp retried in kickoff window')

// no duplicate middle drain (should have exactly one await tryDrainQueue in submitGoal's finally, plus maybe others in file)
const submitGoalBody = src.slice(submitGoalIdx, src.indexOf('\n  setAgentGoalRunner', submitGoalIdx))
const drainsInSubmit = (submitGoalBody.match(/await tryDrainQueue/g) || []).length
assert(drainsInSubmit === 1, `submitGoal has exactly 1 await tryDrainQueue in finally (found ${drainsInSubmit})`)

// ── queueEdit/queueRemove fall-through + promote submitGate ──
const editStart = src.indexOf("ipcMain.handle('agent:queueEdit'")
const warmupStart = src.indexOf("ipcMain.handle('agent:warmup'")
assert(editStart >= 0 && warmupStart > editStart, 'queueEdit handler exists')
const editBlock = src.slice(editStart, warmupStart)
assert(!editBlock.includes('submitGoal'), 'queueEdit must never submitGoal')
assert(editBlock.includes('sandboxEditQueued'), 'queueEdit fall-through sandboxEditQueued')
assert(editBlock.includes("r.message === 'no-resident'"), 'queueEdit sandbox only on no-resident')
assert(!editBlock.includes('队列中无此条'), 'queueEdit must not sandbox on locator miss')

const rmStart = src.indexOf("ipcMain.handle('agent:queueRemove'")
const rmBlock = src.slice(rmStart, editStart)
assert(rmBlock.includes("r.message === 'no-resident'"), 'queueRemove sandbox only on no-resident')
assert(!rmBlock.includes('队列中无此条'), 'queueRemove must not sandbox on locator miss')

const promoStart = src.indexOf("ipcMain.handle('agent:queuePromote'")
const clearStart = src.indexOf("ipcMain.handle('agent:queueClear'")
const promoBlock = src.slice(promoStart, clearStart)
assert(promoBlock.includes('submitGoal'), 'queuePromote idle still submitGoal')

// ── behavioral pure replica ──
console.log('\n--- behavioral replica ---')

// Minimal gate replica: mirrors the real ordering semantics.
async function behavioralTest() {
  const chains = new Map()
  const order = []

  async function fakeSubmit(id, preflightMs, shouldFailBeforeBeginRun = false) {
    // gate preamble
    const prev = chains.get('s1')
    if (prev) await prev
    let releaseChain
    let released = false
    const release = () => { if (released) return; released = true; releaseChain() }
    const chain = new Promise((res) => { releaseChain = res })
    chains.set('s1', chain)
    try {
      // simulate preflight awaits before beginRun
      await new Promise((r) => setTimeout(r, preflightMs))
      if (shouldFailBeforeBeginRun) {
        // early error — no beginRun, release only via finally
        order.push(id + ':early-error')
        return
      }
      // beginRun success -> release
      release()
      order.push(id + ':beginRun')
      // simulate run body (should NOT block next submit)
      await new Promise((r) => setTimeout(r, 50))
      order.push(id + ':finish')
    } finally {
      release()
      if (chains.get('s1') === chain) chains.delete('s1')
    }
  }

  // Three concurrent entries: first wins beginRun first, second/third queue FIFO.
  // Use staggered start but overlapping preflight; durations chosen so
  // without the gate the shortest preflight would win. With gate, arrival order wins.
  const p1 = fakeSubmit('1', 30)
  const p2 = fakeSubmit('2', 5)
  const p3 = fakeSubmit('3', 5)
  await Promise.all([p1, p2, p3])
  const beginOrder = order.filter((x) => x.endsWith(':beginRun'))
  assert(beginOrder[0] === '1:beginRun' && beginOrder[1] === '2:beginRun' && beginOrder[2] === '3:beginRun', 'FIFO beginRun order 1,2,3 (got ' + beginOrder.join(',') + ')')

  // Release-on-early-error: first fails early, second should still proceed (not stall).
  order.length = 0
  chains.clear()
  const q1 = fakeSubmit('A', 10, true)
  const q2 = fakeSubmit('B', 5)
  await Promise.all([q1, q2])
  assert(order.includes('A:early-error'), 'early error recorded')
  assert(order.includes('B:beginRun'), 'second proceeds after early error')
  assert(order.indexOf('A:early-error') < order.indexOf('B:beginRun'), 'early error before second beginRun')

  // Release on beginRun not on finish: B's beginRun should occur before A's finish
  order.length = 0
  chains.clear()
  const r1 = fakeSubmit('X', 20)
  const r2 = fakeSubmit('Y', 5)
  await Promise.all([r1, r2])
  assert(order.indexOf('Y:beginRun') < order.indexOf('X:finish'), 'Y beginRun before X finish (release on beginRun, not finish)')

  console.log('PASS: behavioral replica')
}

await behavioralTest()
console.log('\nAll checks passed')
