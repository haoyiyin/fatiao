#!/usr/bin/env node
import { registerHooks } from 'node:module'
const SHARED_INDEX = new URL('../../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(s, c, n) {
    if (s === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const p = c.parentURL || ''
    const from = /\.ts$/.test(p) && !/node_modules/.test(p)
    if (from && (s.startsWith('./') || s.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(s)) return n(s + '.ts', c)
    return n(s, c)
  },
})
const { computeAdoptEntries, isAutoSessionId } = await import('./sessionAdopt.ts')
let failed = 0
function check(name, cond) { if (cond) console.log(`PASS  ${name}`); else { failed++; console.log(`FAIL  ${name}`) } }

// 1. basic adopt
{
  const local = new Set(['a'])
  const entries = [{ sessionId: 'a', folderName: 'x' }, { sessionId: 'b', folderName: 'y', createdAt: 2 }, { sessionId: 'c', createdAt: 1 }]
  const r = computeAdoptEntries(local, entries, new Set())
  check('local exists not re-added', r.length === 2 && !r.some(x => x.sessionId === 'a'))
  check('adopt both missing', r.some(x=>x.sessionId==='b') && r.some(x=>x.sessionId==='c'))
  check('order stable (input order)', r[0].sessionId === 'b' && r[1].sessionId === 'c')
}
// 2. tombstone not adopted
{
  const r = computeAdoptEntries(new Set(), [{ sessionId: 'dead' }], new Set(['dead']))
  check('tombstone not adopted', r.length === 0)
}
{
  const r = computeAdoptEntries(new Set(), [{ sessionId: 'live' }, { sessionId: 'dead' }], new Set(['dead']))
  check('tombstone filtered among others', r.length === 1 && r[0].sessionId === 'live')
}
// 3. auto_sess_* not adopted
{
  const r = computeAdoptEntries(new Set(), [{ sessionId: 'auto_sess_123' }, { sessionId: 'normal' }], new Set())
  check('auto_sess not adopted', r.length === 1 && r[0].sessionId === 'normal')
  check('isAutoSessionId true', isAutoSessionId('auto_sess_abc') === true)
  check('isAutoSessionId false', isAutoSessionId('sess-123') === false)
}
// 4. index empty / abnormal not crash
{
  check('null entries → empty', computeAdoptEntries(new Set(), null, new Set()).length === 0)
  check('undefined entries → empty', computeAdoptEntries(new Set(), undefined, new Set()).length === 0)
  check('empty array → empty', computeAdoptEntries(new Set(), [], new Set()).length === 0)
  check('null deleted set → works', computeAdoptEntries(new Set(), [{ sessionId: 'x' }], null).length === 1)
  check('invalid entry skipped', computeAdoptEntries(new Set(), [null, { sessionId: '' }, { sessionId: 'ok' }], new Set()).length === 1)
  check('duplicate ids deduped', (()=>{ const r=computeAdoptEntries(new Set(), [{sessionId:'a'},{sessionId:'a'}], new Set()); return r.length===1 })())
}
// 5. combined
{
  const local = new Set(['have'])
  const entries = [{ sessionId: 'have' }, { sessionId: 'auto_sess_1' }, { sessionId: 'dead1' }, { sessionId: 'orphan-folder-not-in-index-not-tested-here' }, { sessionId: 'need-adopt', createdAt: 5 }]
  const r = computeAdoptEntries(local, entries, new Set(['dead1']))
  check('combined filter', r.length === 2 && r.some(x=>x.sessionId==='orphan-folder-not-in-index-not-tested-here') && r.some(x=>x.sessionId==='need-adopt'))
  // actually second entry is just another normal id — still adopted (orphan folder vs index entry is main-side guarantee, not here)
}
// 6. mutation: remove tombstone filter -> must go red
{
  function mutatedComputeAdoptEntries(localIds, indexEntries, _deleted) {
    if (!Array.isArray(indexEntries) || !indexEntries.length) return []
    const out = []; const seen=new Set()
    for (const e of indexEntries){
      if(!e||typeof e!=='object') continue
      const id=e.sessionId; if(typeof id!=='string'||!id) continue
      if(seen.has(id)) continue; seen.add(id)
      if(localIds.has(id)) continue
      // BUG: no deleted check
      if(typeof id==='string'&&id.startsWith('auto_sess_')) continue
      out.push(e)
    }
    return out
  }
  const local = new Set()
  const entries = [{ sessionId: 'dead' }, { sessionId: 'live' }]
  const deleted = new Set(['dead'])
  const real = computeAdoptEntries(local, entries, deleted)
  const mutated = mutatedComputeAdoptEntries(local, entries, deleted)
  check('mutation tombstone removed -> mutated includes dead', mutated.some(x=>x.sessionId==='dead'))
  check('mutation real excludes dead', !real.some(x=>x.sessionId==='dead'))
  check('mutation load-bearing (real vs mutated differ on tombstone)', real.length===1 && mutated.length===2 && !real.some(x=>x.sessionId==='dead') && mutated.some(x=>x.sessionId==='dead'))
}

console.log(`\nsessionAdopt.selfcheck: ${failed===0?'all passed':failed+' FAILED'}`)
if(failed) process.exitCode=1
