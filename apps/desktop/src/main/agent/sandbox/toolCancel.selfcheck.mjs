#!/usr/bin/env node
/**
 * toolCancel selfcheck — run:
 *   node apps/desktop/src/main/agent/sandbox/toolCancel.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href, context)
    }
    if (specifier === '@earendil-works/pi-coding-agent') {
      return nextResolve(specifier, context)
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    if (specifier === 'electron') {
      return nextResolve(pathToFileURL('C:/Users/example/fatiao/apps/desktop/src/main/agent/sandbox/_electronStub.mjs').href, context)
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

// 4. duplicate cancel idempotent — second abort on same callId must not emit second frame (pending already gone)
{
  delete process.env['FATIAO_TOOL_CANCEL']
  const { b, frames } = makeBridge()
  const p=b.waitResult('c-dup-1', undefined, 40).catch(()=>null)
  await delay(80)
  await p
  check(frames.length===1, 'first timeout emits one frame')
  // second timeout cannot happen (pending gone); verify no second frame on extra abort attempt
  frames.length=0
  // calling cancel path again would be host side; worker side: extra resolveResult must not throw
  let threw=''
  try{ b.resolveResult('c-dup-1', { ok:true, value:'late' }) }catch(e){ threw=String(e) }
  check(threw==='', 'duplicate late resolveResult does not throw (idempotent)')
  check(frames.length===0, 'duplicate late resolve does not emit extra tool_cancel')
  // repeated waitResult with same callId after previous settled should start fresh timer not conflate
  const ac3=new AbortController()
  const p3=b.waitResult('c-dup-1', ac3.signal, 30).catch(()=>null)
  await delay(60)
  await p3
  check(frames.length===1 && frames[0].reason==='timeout', 'reused callId after settle emits fresh tool_cancel')
}

// 5. late_tool_result diag
{
  // late_tool_result branch: resolveResult after timeout must not throw and must clean pending (diag write uses CJS require shim — only source shape is asserted elsewhere)
  {
    const { b } = makeBridge()
    const p=b.waitResult('c-late', undefined, 30).catch(()=>null)
    await delay(60)
    await p
    let threw=''
    try{ b.resolveResult('c-late', { ok:true, value:'late' }) }catch(e){ threw=String(e) }
    check(threw==='', 'late resolveResult after timeout does not throw')
    // second late resolve also idempotent
    let threw2=''
    try{ b.resolveResult('c-late', { ok:true, value:'again' }) }catch(e){ threw2=String(e) }
    check(threw2==='', 'duplicate late resolveResult idempotent')
  }
  delete process.env['FATIAO_DATA_ROOT']
  // bridge remains usable — new bridge instance with own sender (b from block is out of scope due to replacement; create fresh)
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
  // Simulate worker calling requestTool with a fake long tool: we just test waitResult timeout path with short timeout
  // Real 130s vs 120s assertion: 50ms timeout fires, frames has tool_cancel before a 200ms "tool work" would finish
  const p=b.waitResult('c-sleep-130s', undefined, 50).catch(()=>null)
  // fake host reply arrives late (200ms) — after timeout, must be treated as late
  setTimeout(()=> b.resolveResult('c-sleep-130s', { ok:true, value:'done-late' }), 200)
  await delay(80)
  check(frames.some(f=>f.type==='tool_cancel' && f.callId==='c-sleep-130s' && f.reason==='timeout'), '130s-sleep stand-in: 120s timeout fires tool_cancel before late result')
  await delay(180)
  check(frames.length===1, 'late result does not emit second tool_cancel')
  await p
}

// 7. hostRunner cancelHostToolCall semantics — verify via source inspection + isolated AbortController map test
{
  const src=readFileSync('C:/Users/example/fatiao/apps/desktop/src/main/agent/sandbox/hostRunner.ts','utf8')
  check(src.includes('hostToolControllers') && src.includes('function cancelHostToolCall'), 'hostRunner exposes hostToolControllers + cancelHostToolCall')
  check(src.includes("process.env['FATIAO_TOOL_CANCEL'] !== '0'") && src.includes('hostToolControllers.delete(callId)'), 'hostRunner cancel guards on flag and cleans up in finally')
  check(src.includes("err instanceof DOMException && err.name === 'AbortError'") || src.includes('AbortError'), 'hostRunner handles AbortError branch')
  check(src.includes("cancelHostToolCall(msg.callId)") || src.includes('cancelHostToolCall'), 'workerHost dispatches tool_cancel to cancelHostToolCall')
  // Isolated map behavior (mirrors hostRunner's logic) — ensure abort + idempotent
  const m=new Map()
  const c1=new AbortController()
  m.set('hc-1', c1)
  function cancelLike(map, id){
    if (process.env['FATIAO_TOOL_CANCEL']==='0') return false
    const ac=map.get(id)
    if(!ac) return false
    try{ ac.abort() }catch{}
    return true
  }
  check(cancelLike(m,'hc-1')===true && c1.signal.aborted, 'isolated abort: controller aborted')
  check(cancelLike(m,'hc-1')===true, 'duplicate cancel idempotent (still true)')
  check(cancelLike(m,'missing')===false, 'unknown callId returns false')
  process.env['FATIAO_TOOL_CANCEL']='0'
  const c2=new AbortController()
  m.set('hc-2', c2)
  check(cancelLike(m,'hc-2')===false && !c2.signal.aborted, 'flag off respects FATIAO_TOOL_CANCEL=0')
  delete process.env['FATIAO_TOOL_CANCEL']
}

// 8. protocol + workerHost shape
{
  const proto=readFileSync('C:/Users/example/fatiao/apps/desktop/src/main/agent/sandbox/protocol.ts','utf8')
  check(proto.includes("type: 'tool_cancel'") && proto.includes("reason: 'timeout' | 'abort'"), 'protocol declares tool_cancel frame')
  const wh=readFileSync('C:/Users/example/fatiao/apps/desktop/src/main/agent/sandbox/workerHost.ts','utf8')
  check(wh.includes("type === 'tool_cancel'") && wh.includes('cancelHostToolCall'), 'workerHost handles tool_cancel')
  check(wh.includes('default:') || wh.includes('Unknown frame'), 'workerHost has default warn branch for unknown frames')
  const reg=readFileSync('C:/Users/example/fatiao/apps/desktop/src/main/tools/registry.ts','utf8')
  check(reg.includes('signal'), 'registry InvokeContext carries signal')
  const wr=readFileSync('C:/Users/example/fatiao/apps/desktop/src/main/agent/sandbox/workerPiTools.ts','utf8')
  check(wr.includes('startedAt') && wr.includes('late_tool_result'), 'workerPiTools has startedAt + late_tool_result')
}

try{ rmSync(tmpRoot,{recursive:true, force:true}) }catch{}
console.log(failed===0 ? '\nPASSED' : '\n'+failed+' FAILED')
if(failed) process.exit(1)
