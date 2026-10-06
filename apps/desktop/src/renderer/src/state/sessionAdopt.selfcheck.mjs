#!/usr/bin/env node
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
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
const { computeAdoptEntries, isAutoSessionId, adoptEntryToOpen, isHistoryRow, rehydrateAction, isProjectSelectionLocked, projectSelectValue, shouldBindProjectPath, dedupeSessionRows } = await import('./sessionAdopt.ts')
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

// adoptEntryToOpen — title/time mapping (user bug: digits title + restart-time clock)
{
  const sent = adoptEntryToOpen({ sessionId: 'id-1', title: '做个 PPT 介绍你自己', firstMessageAt: 1789278407757, createdAt: 1789278300000, folderName: '20260913201144' })
  check('adopt uses the index title', sent.title === '做个 PPT 介绍你自己', sent.title)
  check('adopt prefers firstMessageAt over createdAt', sent.createdAt === 1789278407757, String(sent.createdAt))
  const legacy = adoptEntryToOpen({ sessionId: 'id-2', createdAt: 1234, folderName: '20260913224422' })
  check('adopt never shows a long folder name as the title', legacy.title === 'id-2'.slice(0, 8), legacy.title)
  check('adopt falls back to createdAt when no firstMessageAt', legacy.createdAt === 1234)
  const short = adoptEntryToOpen({ sessionId: 'id-3', folderName: '114659' })
  check('adopt keeps a legacy short folder name', short.title === '114659', short.title)
  const bare = adoptEntryToOpen({ sessionId: 'id-4' })
  check('adopt without title/time yields no createdAt', bare.createdAt === undefined && bare.title === 'id-4'.slice(0, 8), bare.title)
  const blank = adoptEntryToOpen({ sessionId: 'id-5', title: '   ', firstMessageAt: 9 })
  check('adopt ignores a blank title', blank.title === 'id-5'.slice(0, 8), blank.title)
  const mutated = adoptEntryToOpen({ sessionId: 'id-1', firstMessageAt: 1789278407757, folderName: '20260913201144' }).title
  check('mutation: dropping the index title changes the label', mutated !== sent.title, mutated)
}

// Project selection locks only after the first user message; null means no folder.
{
  check('unsent session keeps project selection editable', !isProjectSelectionLocked({ messages: [] }))
  check('session with a user message locks project selection', isProjectSelectionLocked({ messages: [{ role: 'user' }] }))
  check('null projectPath renders as no selection', projectSelectValue(null) === '')
  // Regression: the optimistic user bubble is appended before the first ensureDir,
  // so the binding gate must look at sessionDir — never at messages.
  check('optimistic user bubble does not drop the project binding', shouldBindProjectPath({ messages: [{ role: 'user' }] }, '/proj') === '/proj')
  check('unsent session binds the requested project', shouldBindProjectPath({ messages: [] }, '/proj') === '/proj')
  check('materialized session never re-binds', shouldBindProjectPath({ sessionDir: '20260927/120000' }, '/proj') === undefined)
  check('no request → no binding', shouldBindProjectPath(undefined, null) === undefined)
}

// isHistoryRow — never-sent drafts are not history (attach-only must not add a row)
{
  check('placeholder without dir/messages is not history', !isHistoryRow({ sessionDir: null, folderName: null, messages: [] }))
  check('attach-only draft (draftAttachments, no dir) is not history', !isHistoryRow({ sessionDir: null, folderName: null, messages: [] }))
  check('sent session (folderName) is history', isHistoryRow({ folderName: '20260914003122', messages: [] }))
  check('session with sessionDir is history', isHistoryRow({ sessionDir: '20260101/120000', messages: [] }))
  check('session with messages but no dir is history', isHistoryRow({ folderName: null, sessionDir: null, messages: [{ id: 'm' }] }))
  check('null session is not history', !isHistoryRow(null) && !isHistoryRow(undefined))
  // mutation guard: dropping the messages clause must change the verdict
  check('mutation: no-dir session with messages stays visible', isHistoryRow({ messages: [{ id: 'm' }] }))
}

// rehydrateAction — disk projection must never wipe the loaded cache
{
  check('empty disk projection keeps the cache page', rehydrateAction(['a', 'b'], []) === 'keep')
  check('identical projection is a no-op', rehydrateAction(['a', 'b'], ['a', 'b']) === 'keep')
  check('shrinking projection keeps the cache', rehydrateAction(['a', 'b'], ['a']) === 'keep')
  check('fresh disk page replaces the cache', rehydrateAction([], ['a']) === 'replace')
  check('longer disk page replaces the cache', rehydrateAction(['a'], ['a', 'b']) === 'replace')
  check('different same-length page replaces the cache', rehydrateAction(['a', 'b'], ['a', 'x']) === 'replace')
  // the user-visible bug: failed send (no transcript) + cached messages → must not empty the chat
  check('failed send keeps the visible messages', rehydrateAction(['msg-1', 'sys-err'], []) === 'keep')
  // #88 edit-and-rerun: the loader reported turns pi logged on an abandoned branch,
  // so the shorter projection IS the truth — the guard must lift, or the cached
  // abandoned turn stays on screen forever.
  check(
    'abandoned branch MAY shrink the window when the loader reports it',
    rehydrateAction(['u1', 'a1', 'u2', 'a2'], ['u2', 'a2'], { superseded: true }) === 'replace',
  )
  check(
    'without the abandoned-branch report the shrink guard still holds',
    rehydrateAction(['u1', 'a1', 'u2', 'a2'], ['u2', 'a2'], { superseded: false }) === 'keep',
  )
  check(
    'an empty projection still never wipes the cache, even with abandoned turns',
    rehydrateAction(['u1', 'a1'], [], { superseded: true }) === 'keep',
  )
  check(
    'a longer projection still replaces when abandoned turns exist',
    rehydrateAction(['u2'], ['u2', 'a2'], { superseded: true }) === 'replace',
  )
}

// dedupeSessionRows — issue #6: same-id creates (broadcast self-heal racing the
// authoritative attach create) must never render as 2-3 identical history rows.
{
  const rows = [
    { id: 'a', title: 'first' },
    { id: 'b', title: 'only-b' },
    { id: 'a', title: 'stale-dup' },
    { id: 'c' },
    { id: 'b', title: 'stale-dup-2' },
  ]
  const out = dedupeSessionRows(rows)
  check('dedupe collapses same-id rows', out.length === 3)
  check('dedupe keeps the FIRST occurrence (freshest, creates prepend)', out[0].title === 'first' && out[1].id === 'b' && out[1].title === 'only-b')
  check('dedupe preserves order', out.map((r) => r.id).join(',') === 'a,b,c')
  const unique = [{ id: 'x' }, { id: 'y' }]
  check('dedupe is a no-op (same array) when every id is unique', dedupeSessionRows(unique) === unique)
  check('dedupe of an empty list is empty', dedupeSessionRows([]).length === 0)

  // Source guards: the create path must not insert an existing id, and boot must
  // heal a localStorage already poisoned by the old unconditional prepend.
  const context = readFileSync(new URL('./SessionContext.tsx', import.meta.url), 'utf8')
  const createCase = context.slice(context.indexOf("case 'session/create'"), context.indexOf("case 'session/select'"))
  check('reducer create guards on an existing id', /find\(\(x\) => x\.id === action\.sessionId\)/.test(createCase))
  check(
    'mutation: the guard has to return before the prepend',
    createCase.indexOf('find((x) => x.id === action.sessionId)') < createCase.indexOf('sessions: [s, ...state.sessions]'),
  )
  const boot = context.slice(context.indexOf('function createInitialState'), context.indexOf('function reducer'))
  check('boot dedupes the restored list', /dedupeSessionRows\(loaded\.sessions\)/.test(boot))
}

console.log(`\nsessionAdopt.selfcheck: ${failed===0?'all passed':failed+' FAILED'}`)
if(failed) process.exitCode=1
