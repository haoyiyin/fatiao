#!/usr/bin/env node
/**
 * sessionTitle host-service selfcheck — the `setSessionTitle` capability.
 * Run: node --import tsx apps/desktop/src/main/session/sessionTitle.selfcheck.mjs
 * Covers: decideSessionTitle against a temp dataRoot (change + previous,
 * idempotent no-op, missing entry, tombstoned entry, whitespace normalization +
 * 60-char truncation, empty-title rejection, non-object args) and that
 * setSessionTitleService folds every store throw into { ok:false } instead of
 * throwing. No Electron, no renderer.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { setSessionsDataRoot, ensureSessionDir, getSessionEntry, deleteSessionDir, setSessionTitle } = await import('./store.ts')
const { decideSessionTitle, setSessionTitleService } = await import('./sessionTitle.ts')

let failed = 0
function check(name, cond, extra) {
  if (cond) console.log(`PASS  ${name}`)
  else { failed++; console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`) }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-sessiontitle-'))
try {
  setSessionsDataRoot(dataRoot)

  // ── 1. changed on an existing untitled entry (previous absent) ──
  const created = 'sess-title-created'
  ensureSessionDir(created) // attach-only: materializes an entry with no title
  const c1 = decideSessionTitle({ sessionId: created, title: '微信 agent · 微信' })
  check('valid request accepted', c1.ok === true, JSON.stringify(c1))
  check('first title reports changed', c1.ok === true && c1.value.changed === true, JSON.stringify(c1))
  check('set title persisted', getSessionEntry(created)?.title === '微信 agent · 微信', JSON.stringify(getSessionEntry(created)))

  // ── 2. change + previous on an already-titled entry ──
  const prev = setSessionTitle(created, '工作助理 · 飞书')
  check('overwrite reports changed', prev.changed === true && prev.title === '工作助理 · 飞书', JSON.stringify(prev))
  check('previous is the replaced title', prev.previous === '微信 agent · 微信', JSON.stringify(prev))
  check('overwrite persisted', getSessionEntry(created)?.title === '工作助理 · 飞书')

  // ── 3. idempotent no-op ──
  const noop = setSessionTitle(created, '工作助理 · 飞书')
  check('same title is a no-op', noop.changed === false && noop.title === '工作助理 · 飞书', JSON.stringify(noop))
  check('no-op still surfaces previous', noop.previous === '工作助理 · 飞书', JSON.stringify(noop))

  // ── 4. whitespace normalization + 60-char truncation ──
  const messy = '  a   b\n c\t '  // 6 significant chars
  const n1 = setSessionTitle(created, messy)
  check('whitespace collapses to one line', n1.title === 'a b c', JSON.stringify(n1))
  const long = 'x'.repeat(120)
  const n2 = setSessionTitle(created, long)
  check('over-long title truncates (not rejects)', n2.changed === true && n2.title.length === 60, JSON.stringify(n2))
  check('truncation persisted at 60 chars', getSessionEntry(created)?.title?.length === 60)

  // ── 5. createdAt / firstMessageAt are never touched ──
  const stamped = 'sess-title-stamped'
  ensureSessionDir(stamped, '第一条消息')
  const before = getSessionEntry(stamped)
  setSessionTitle(stamped, '新的标题')
  const after = getSessionEntry(stamped)
  check('createdAt untouched by setSessionTitle', after.createdAt === before.createdAt)
  check('firstMessageAt untouched by setSessionTitle', after.firstMessageAt === before.firstMessageAt)
  check('title actually replaced', after.title === '新的标题')

  // ── 6. missing entry → refused, never created ──
  const missing = 'sess-title-missing'
  let missingThrew = false
  try { setSessionTitle(missing, 'x') } catch (err) { missingThrew = err instanceof Error && err.message === 'session not found' }
  check('missing entry throws session not found', missingThrew)
  check('missing entry is never created', getSessionEntry(missing) === null, JSON.stringify(getSessionEntry(missing)))
  const m1 = decideSessionTitle({ sessionId: missing, title: 'x' })
  check('decide folds missing entry to ok:false', m1.ok === false && m1.message === 'session not found', JSON.stringify(m1))

  // ── 7. tombstoned entry → refused, never resurrected ──
  const gone = 'sess-title-gone'
  ensureSessionDir(gone, '准备删除')
  deleteSessionDir(gone)
  let tombThrew = false
  try { setSessionTitle(gone, '复活') } catch (err) { tombThrew = err instanceof Error && err.message === 'session not found' }
  check('tombstoned entry throws session not found', tombThrew)
  check('tombstoned entry stays gone', getSessionEntry(gone) === null)
  const t1 = decideSessionTitle({ sessionId: gone, title: '复活' })
  check('decide folds tombstone to ok:false', t1.ok === false && t1.message === 'session not found', JSON.stringify(t1))

  // ── 8. empty title after trim → rejected ──
  for (const bad of ['', '   ', '\n\t']) {
    let threw = false
    try { setSessionTitle(created, bad) } catch (err) { threw = err instanceof Error && err.message === 'Invalid session title' }
    check(`empty title ${JSON.stringify(bad)} rejected`, threw)
    const r = decideSessionTitle({ sessionId: created, title: bad })
    check(`decide folds empty title ${JSON.stringify(bad)}`, r.ok === false && r.message === 'Invalid session title', JSON.stringify(r))
  }
  check('rejected empty title left the stored title intact', getSessionEntry(created)?.title === 'x'.repeat(60))

  // ── 9. non-object / malformed args → ok:false, no throw ──
  const badArgs = [
    [null, 'null'],
    ['not-an-object', 'string'],
    [42, 'number'],
    [{}, 'empty object'],
    [{ sessionId: 'sess-title-created' }, 'missing title'],
    [{ sessionId: '', title: 'x' }, 'empty sessionId'],
    [{ sessionId: 7, title: 'x' }, 'non-string sessionId'],
    [{ sessionId: 'sess-title-created', title: 9 }, 'non-string title'],
  ]
  for (const [arg, label] of badArgs) {
    let threw = false
    let res
    try { res = decideSessionTitle(arg) } catch { threw = true }
    check(`decideSessionTitle(${label}) never throws`, threw === false)
    check(`decideSessionTitle(${label}) returns ok:false`, res && res.ok === false, JSON.stringify(res))
  }

  // ── 10. the service boundary never throws ──
  let svcThrew = false
  let svc
  try { svc = setSessionTitleService({ sessionId: missing, title: 'x' }) } catch { svcThrew = true }
  check('setSessionTitleService never throws on store failure', svcThrew === false)
  check('service returns ok:false for a missing session', svc && svc.ok === false && svc.message === 'session not found', JSON.stringify(svc))
  check('service returns ok:false for non-object args (never throws)', setSessionTitleService(null).ok === false)
  check('service returns ok:false for a non-string title', setSessionTitleService({ sessionId: created, title: 3 }).ok === false)
  check('service returns ok:false for empty title', setSessionTitleService({ sessionId: created, title: '  ' }).ok === false)

  // ── 11. service success shape (notifications are detached best-effort) ──
  const okEntry = 'sess-title-ok'
  ensureSessionDir(okEntry, '')
  const svcOk = setSessionTitleService({ sessionId: okEntry, title: 'agent · 微信' })
  check('service success is { ok:true, value:{changed,title} }', svcOk.ok === true && svcOk.value.changed === true && svcOk.value.title === 'agent · 微信', JSON.stringify(svcOk))
  const svcNoop = setSessionTitleService({ sessionId: okEntry, title: 'agent · 微信' })
  check('service no-op reports changed:false', svcNoop.ok === true && svcNoop.value.changed === false, JSON.stringify(svcNoop))

  // ui-event persisted by the detached notifier (reload reprojects the title)
  await new Promise((r) => setTimeout(r, 50))
  const uiFile = join(dataRoot, 'sessions', getSessionEntry(okEntry).relativeDir, 'ui-events.jsonl')
  let uiLines = []
  try { uiLines = readFileSync(uiFile, 'utf8').split('\n').filter(Boolean) } catch { uiLines = [] }
  const titleEvent = uiLines.map((l) => JSON.parse(l)).find((e) => e.k === 'title')
  check('a title ui-event is appended on change', titleEvent && titleEvent.id === okEntry && titleEvent.d.title === 'agent · 微信', JSON.stringify(uiLines))
} finally {
  try { rmSync(dataRoot, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log(failed === 0 ? '\nOK — sessionTitle service' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
