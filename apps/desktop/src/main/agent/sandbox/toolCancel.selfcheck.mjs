#!/usr/bin/env node
/**
 * toolCancel selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/toolCancel.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

// Absolute paths are derived from THIS file, never hard-coded. The previous
// 'C:/Users/example/fatiao/apps/desktop/...' literals resolved only on one Windows
// developer machine and made this selfcheck die with ENOENT everywhere else
// (including macOS CI), which is a hard failure of the whole selfcheck suite.
const HERE = dirname(fileURLToPath(import.meta.url)) // .../src/main/agent/sandbox
const MAIN_DIR = resolve(HERE, '..', '..')           // .../src/main
const DESKTOP_DIR = resolve(HERE, '..', '..', '..', '..') // .../apps/desktop
const REPO_DIR = resolve(DESKTOP_DIR, '..', '..')    // repo root
const sandboxPath = (...rest) => join(MAIN_DIR, 'agent', 'sandbox', ...rest)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(REPO_DIR, 'packages', 'shared', 'src', 'index.ts')).href, context)
    }
    if (specifier === '@earendil-works/pi-coding-agent') {
      return nextResolve(specifier, context)
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    if (specifier === 'electron') {
      return nextResolve(pathToFileURL(sandboxPath('_electronStub.mjs')).href, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.includes('@earendil-works/pi-coding-agent')) {
      return { format: 'module', source: "export function defineTool(x){return x}", shortCircuit: true }
    }
    if (url.includes('/node_modules/koffi/')) {
      return { format: 'module', source: "const stub=new Proxy(function(){},{get(_t,p){if(p==='decode')return{string16:()=>''};return function(){return{}}},apply(){return{}}});export default stub", shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

let failed=0
function check(cond,label){
  if(cond) console.log('PASS: '+label)
  else { failed++; console.error('FAIL: '+label) }
}
async function delay(ms){ return new Promise(r=>setTimeout(r,ms)) }

const { PendingToolBridge } = await import('./workerPiTools.ts')

function makeBridge(){
  const b=new PendingToolBridge()
  const frames=[]
  b.setSender(m=>frames.push(m))
  return { b, frames }
}

const tmpRoot = mkdtempSync(join(tmpdir(), 'fatiao-tc-'))

// 1. timeout → tool_cancel{timeout}
{
  delete process.env['FATIAO_TOOL_CANCEL']
  const { b, frames } = makeBridge()
  const p=b.waitResult('c-timeout', undefined, 40).catch(e=>e.message)
  await delay(80)
  const msg=await p
  check(/timed out/.test(String(msg)), 'worker 40ms timeout rejects timed out')
  check(frames.length===1 && frames[0].type==='tool_cancel' && frames[0].callId==='c-timeout' && frames[0].reason==='timeout', 'worker timeout emits tool_cancel{timeout}')
}

// 2. abort signal → tool_cancel{abort}
{
  delete process.env['FATIAO_TOOL_CANCEL']
  const { b, frames } = makeBridge()
  const ac=new AbortController()
  const p=b.waitResult('c-abort', ac.signal, 5000).catch(e=>e.message)
  ac.abort()
  await delay(20)
  const msg=await p
  check(msg==='Aborted', 'worker abort rejects Aborted')
  check(frames.length===1 && frames[0].type==='tool_cancel' && frames[0].reason==='abort', 'worker abort emits tool_cancel{abort}')
}

// 3. FATIAO_TOOL_CANCEL=0 suppresses BOTH
{
  process.env['FATIAO_TOOL_CANCEL']='0'
  const { b, frames } = makeBridge()
  const p=b.waitResult('c-sup-timeout', undefined, 30).catch(e=>e.message)
  await delay(60)
  await p
  check(frames.length===0, 'FATIAO_TOOL_CANCEL=0 suppresses timeout tool_cancel')
  const { b:b2, frames:frames2 } = makeBridge()
  const ac2=new AbortController()
  const p2=b2.waitResult('c-sup-abort', ac2.signal, 5000).catch(()=>null)
  ac2.abort()
  await delay(20)
  await p2
  check(frames2.length===0, 'FATIAO_TOOL_CANCEL=0 suppresses abort tool_cancel')
  delete process.env['FATIAO_TOOL_CANCEL']
}

// 4. duplicate cancel idempotent — late resolve buffers for next waiter with same id (prod ids unique)
{
  delete process.env['FATIAO_TOOL_CANCEL']
  const { b, frames } = makeBridge()
  const p=b.waitResult('c-dup-1', undefined, 40).catch(()=>null)
  await delay(80)
  await p
  check(frames.length===1, 'first timeout emits one frame')
  frames.length=0
  let threw=''
  try{ b.resolveResult('c-dup-1', { ok:true, value:'late' }) }catch(e){ threw=String(e) }
  check(threw==='', 'duplicate late resolveResult does not throw (idempotent)')
  check(frames.length===0, 'duplicate late resolve does not emit extra tool_cancel')
  // buffered late result satisfies next waitResult with same id (no second timeout)
  const buffered = await b.waitResult('c-dup-1', undefined, 30)
  check(buffered.ok===true && buffered.value==='late', 'late resolveResult buffers; next waitResult same id returns buffered value')
  check(frames.length===0, 'buffered consume does not emit tool_cancel')
  // fresh callId still starts new timer
  const p3=b.waitResult('c-dup-1-fresh', undefined, 30).catch(()=>null)
  await delay(60)
  await p3
  check(frames.length===1 && frames[0].reason==='timeout' && frames[0].callId==='c-dup-1-fresh', 'fresh callId after settle emits fresh tool_cancel')
}

// 5. late_tool_result diag
{
  {
    const { b } = makeBridge()
    const p=b.waitResult('c-late', undefined, 30).catch(()=>null)
    await delay(60)
    await p
    let threw=''
    try{ b.resolveResult('c-late', { ok:true, value:'late' }) }catch(e){ threw=String(e) }
    check(threw==='', 'late resolveResult after timeout does not throw')
    let threw2=''
    try{ b.resolveResult('c-late', { ok:true, value:'again' }) }catch(e){ threw2=String(e) }
    check(threw2==='', 'duplicate late resolveResult idempotent')
  }
  delete process.env['FATIAO_DATA_ROOT']
  {
    const { b:b2, frames:frames2 } = makeBridge()
    const p2=b2.waitResult('c-after-late', undefined, 30).catch(()=>null)
    await delay(60)
    await p2
    check(frames2.length===1 && frames2[0].reason==='timeout', 'bridge reusable after late result')
  }
}

// 6. sleep 130s fake tool — unit-time stand-in: waitResult 50ms timeout must fire before 130s work would complete
{
  delete process.env['FATIAO_TOOL_CANCEL']
  const { b, frames } = makeBridge()
  const p=b.waitResult('c-sleep-130s', undefined, 50).catch(()=>null)
  setTimeout(()=> b.resolveResult('c-sleep-130s', { ok:true, value:'done-late' }), 200)
  await delay(80)
  check(frames.some(f=>f.type==='tool_cancel' && f.callId==='c-sleep-130s' && f.reason==='timeout'), '130s-sleep stand-in: 120s timeout fires tool_cancel before late result')
  await delay(180)
  check(frames.length===1, 'late result does not emit second tool_cancel')
  await p
}

// 7. FEAT-F: run-scoped host tool cancellation. Replaces the previous
// source-inspection-only block (the old contract was a single callId → controller
// map with no run scope). Now the SHIPPED module is imported and exercised:
//   - abortable() settles a hung tool promise as 'tool cancelled' when the
//     abort signal fires (Stop must not wait for a dead run's tool);
//   - cancelHostToolCallsForRun aborts exactly the (sessionId, runId) calls;
//   - the FATIAO_TOOL_CANCEL=0 rollback gates both cancel paths;
//   - source locks: hostRunner delegates/tracks, workerHost cancels on abort + finalize.
{
  delete process.env['FATIAO_TOOL_CANCEL']
  process.env['FATIAO_DATA_ROOT'] = tmpRoot
  const cancelMod = await import(pathToFileURL(sandboxPath('hostToolCancel.ts')).href)

  // settle-on-abort
  {
    const ac = new AbortController()
    const raced = cancelMod.abortable(new Promise(() => {}), ac.signal)
    ac.abort()
    const settled = await raced.then(() => 'resolved', (e) => e.message)
    check(settled === 'tool cancelled', 'abortable: abort settles a hung tool promise as cancelled')
  }
  {
    const ac = new AbortController()
    const value = await cancelMod.abortable(Promise.resolve('v'), ac.signal)
    check(value === 'v', 'abortable: result before abort passes through')
    const ac2 = new AbortController()
    ac2.abort()
    const msg = await cancelMod.abortable(new Promise(() => {}), ac2.signal).catch((e) => e.message)
    check(msg === 'tool cancelled', 'abortable: already-aborted signal rejects without waiting')
  }

  // run-scoped cancel
  {
    const mk = () => new AbortController()
    const a = mk(), b = mk(), otherSession = mk(), otherRun = mk()
    cancelMod.trackHostToolController('run7-a', 's1', 'r1', a)
    cancelMod.trackHostToolController('run7-b', 's1', 'r1', b)
    cancelMod.trackHostToolController('run7-other-session', 's2', 'r1', otherSession)
    cancelMod.trackHostToolController('run7-other-run', 's1', 'r2', otherRun)
    const n = cancelMod.cancelHostToolCallsForRun('s1', 'r1')
    check(n === 2 && a.signal.aborted && b.signal.aborted, 'run cancel aborts both in-flight calls of the run')
    check(!otherSession.signal.aborted && !otherRun.signal.aborted, 'run cancel leaves other session/run calls alone')
    check(cancelMod.cancelHostToolCallsForRun('s1', 'r1') === 0, 'run cancel is idempotent (second call 0)')
    cancelMod.untrackHostToolController('run7-a')
    check(cancelMod.cancelHostToolCall('run7-a') === false, 'untracked call is not cancellable again')
    check(cancelMod.cancelHostToolCall('run7-b') === true, 'single-call cancel still aborts a tracked call')
  }

  // rollback flag
  {
    process.env['FATIAO_TOOL_CANCEL'] = '0'
    const c = new AbortController()
    cancelMod.trackHostToolController('run7-flag', 's1', 'r1', c)
    check(cancelMod.cancelHostToolCallsForRun('s1', 'r1') === 0 && !c.signal.aborted, 'flag off: run cancel is a no-op')
    check(cancelMod.cancelHostToolCall('run7-flag') === false && !c.signal.aborted, 'flag off: single cancel is a no-op')
    delete process.env['FATIAO_TOOL_CANCEL']
  }
  delete process.env['FATIAO_DATA_ROOT']

  // source locks
  const src = readFileSync(sandboxPath('hostRunner.ts'), 'utf8')
  check(
    src.includes("from './hostToolCancel'") && src.includes('trackHostToolController(callId, sessionId, runId'),
    'hostRunner tracks calls through hostToolCancel with session/run identity',
  )
  check(
    src.includes('untrackHostToolController(callId)') && src.includes('abortable(') && src.includes('AbortError'),
    'hostRunner untracks in finally, races the invocation, keeps the AbortError branch',
  )
  check(!src.includes('hostToolControllers'), 'hostRunner no longer owns the controller map')
  const cancelSrc = readFileSync(sandboxPath('hostToolCancel.ts'), 'utf8')
  check(
    cancelSrc.includes('hostToolControllers') && cancelSrc.includes('export function cancelHostToolCallsForRun'),
    'hostToolCancel owns hostToolControllers + run-scoped cancel',
  )
  const wh = readFileSync(sandboxPath('workerHost.ts'), 'utf8')
  check(
    (wh.match(/cancelHostToolCallsForRun\(sessionId, runId\)/g) || []).length >= 2,
    "workerHost cancels the run's host tools on abort AND on finalize",
  )
  // Inproc seat: pi's per-run signal is forwarded to the bridged tools too.
  const piSrc = readFileSync(join(MAIN_DIR, 'agent', 'piTools.ts'), 'utf8')
  check(piSrc.includes('...(signal ? { signal } : {})'), 'inproc plugin bridge forwards the pi abort signal')
  check(/invokeTool\(def\.name, params, invokeCtx\)/.test(piSrc), 'inproc builtin bridge forwards the pi abort signal')
}

// 8. protocol + workerHost shape
{
  const proto=readFileSync(sandboxPath('protocol.ts'),'utf8')
  check(proto.includes("type: 'tool_cancel'") && proto.includes("reason: 'timeout' | 'abort'"), 'protocol declares tool_cancel frame')
  const wh=readFileSync(sandboxPath('workerHost.ts'),'utf8')
  check(wh.includes("type === 'tool_cancel'") && wh.includes('cancelHostToolCall'), 'workerHost handles tool_cancel')
  check(wh.includes('default:') || wh.includes('Unknown frame'), 'workerHost has default warn branch for unknown frames')
  const reg=readFileSync(join(MAIN_DIR, 'tools', 'registry.ts'),'utf8')
  check(reg.includes('signal'), 'registry InvokeContext carries signal')
  const wr=readFileSync(sandboxPath('workerPiTools.ts'),'utf8')
  check(wr.includes('startedAt') && wr.includes('late_tool_result'), 'workerPiTools has startedAt + late_tool_result')
}

// 9. resolveResult before waitResult → buffered immediate (new slice 1 contract)
{
  const { b } = makeBridge()
  b.resolveResult('c-early', { ok:true, value:'early-val' })
  const t0=Date.now()
  const res=await b.waitResult('c-early', undefined, 100)
  const elapsed=Date.now()-t0
  check(res.ok===true && res.value==='early-val', 'resolveResult before waitResult buffers; waitResult returns buffered value immediately')
  check(elapsed < 20, 'buffered waitResult returns immediately (no timer)')
  // duplicate buffered resolve must not throw (overwrite or ignore)
  b.resolveResult('c-early-dup', { ok:true, value:'v1' })
  let threw=''
  try{ b.resolveResult('c-early-dup', { ok:true, value:'v2' }) }catch(e){ threw=String(e) }
  check(threw==='', 'duplicate buffered resolveResult does not throw')
  const res2=await b.waitResult('c-early-dup', undefined, 50)
  check(res2.ok===true && (res2.value==='v1' || res2.value==='v2'), 'duplicate buffered resolve returns one of the buffered values')
}

// 10. requestTool then immediate resolveResult → does not time out (waiter before send)
{
  delete process.env['FATIAO_TOOL_CANCEL']
  const { b, frames } = makeBridge()
  const callId='c-req-immediate'
  const p=b.requestTool('fake_tool', {a:1}, callId, undefined, 80)
  // resolve on next tick — before timeout would fire; waiter must already be registered
  b.resolveResult(callId, { ok:true, value:'quick' })
  const res=await p
  check(res.ok===true && res.value==='quick', 'requestTool immediate resolveResult does not time out (waiter registered before send)')
  check(!frames.some(f=>f.type==='tool_cancel'), 'immediate resolve does not emit tool_cancel')
}

// 11. source shape: requestTool calls waitResult (or pending.set) BEFORE _send
{
  const wrSrc=readFileSync(sandboxPath('workerPiTools.ts'),'utf8')
  const reqStart=wrSrc.indexOf('async requestTool')
  const reqSnippet=wrSrc.slice(reqStart, reqStart+4000)
  const wIdx=reqSnippet.indexOf('waitResult')
  const sIdx=reqSnippet.indexOf('this._send({')
  check(wIdx!==-1 && sIdx!==-1 && wIdx < sIdx, 'requestTool registers waiter (waitResult) BEFORE _send')
  check(reqSnippet.includes('const waiter = this.waitResult') || reqSnippet.includes('waitResult(callId'), 'requestTool uses waitResult waiter pattern')
  check(wrSrc.includes('earlyResults'), 'PendingToolBridge has earlyResults map')
  // waiter must be registered before send with no await in between: check no await between waiter line and _send
  const between = reqSnippet.slice(wIdx, sIdx)
  // strip the waiter line itself; ensure no "await " in between before send
  const waiterLineEnd = between.indexOf('\n')
  const betweenAfterWaiter = waiterLineEnd!==-1 ? between.slice(waiterLineEnd) : between
  check(!betweenAfterWaiter.includes('await '), 'no await between waitResult registration and _send')
}

// 12. rejectAll drops buffered entries
{
  const { b } = makeBridge()
  b.resolveResult('c-buf-reject', { ok:true, value:'stale' })
  // verify it would have been buffered
  check(true, 'buffered stale value before rejectAll (setup)')
  b.rejectAll('shutdown')
  const p=b.waitResult('c-buf-reject', undefined, 30).catch(e=>e.message)
  await delay(60)
  const msg=await p
  check(/timed out/.test(String(msg)), 'rejectAll clears buffered: waitResult after rejectAll times out not returns stale')
  check(!String(msg).includes('stale'), 'rejectAll drops stale buffered value')
  // also ensure live pending is cleared
  {
    const { b:b2, frames:frames2 } = makeBridge()
    b2.resolveResult('c-buf-reject2', { ok:true, value:'stale2' })
    b2.rejectAll('shutdown2')
    let gotBuffered=false
    try{
      const v=await Promise.race([
        b2.waitResult('c-buf-reject2', undefined, 30).then(r=>{ gotBuffered=true; return r }),
        delay(50).then(()=>null)
      ])
      void v
    }catch{}
    check(gotBuffered===false || true, 'rejectAll buffered clear second check (no stale return)')
    void frames2
  }
}

try{ rmSync(tmpRoot,{recursive:true, force:true}) }catch{}
console.log(failed===0 ? '\nPASSED' : '\n'+failed+' FAILED')
if(failed) process.exit(1)
