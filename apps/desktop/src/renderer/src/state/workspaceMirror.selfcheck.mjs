#!/usr/bin/env node
/**
 * workspaceMirror.selfcheck.mjs — the renderer-side dev-server address invariant.
 *
 * Run:
 *   node apps/desktop/src/renderer/src/state/workspaceMirror.selfcheck.mjs
 *   FATIAO_WORKSPACEMIRROR_NEGCTL=1 node ...   # must exit 1
 *
 * Real-machine E2E (2026-10-07): the dev server reported port 5174 because 5173 was taken, but the
 * panel bar showed `127.0.0.1:5173` — the mirror kept the REQUESTED port and had no url. The fix is
 * that the reported value wins and a later partial push never wipes it; this file proves the merge
 * behind that, including the `starting`→`ready` port change.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

const mod = await import('./workspaceMirror.ts')
const { mergeWorkspaceMirror, applyWorkspaceState } = mod

const NEG = process.env.FATIAO_WORKSPACEMIRROR_NEGCTL ?? ''
let failed = 0
let checks = 0
function check(label, cond) {
  checks++
  const ok = NEG === '1' ? !cond : cond
  if (ok) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── requested port → reported port ─────────────────────────────────────────
{
  // The dev server wanted 5173, could not bind, and reported 5174.
  const starting = mergeWorkspaceMirror(undefined, { status: 'starting', port: 5173 })
  check('starting push carries the requested port', starting.port === 5173 && starting.status === 'starting')
  check('starting push has no url', starting.url === undefined)

  const ready = mergeWorkspaceMirror(starting, {
    status: 'ready',
    port: 5174,
    url: 'http://localhost:5174/',
  })
  check('REPORTED port (5174) replaces the requested one (5173)', ready.port === 5174)
  check('reported url is mirrored', ready.url === 'http://localhost:5174/')
  check('status advances to ready', ready.status === 'ready')
  check('mirror host:port reflects the report', ready.url.replace(/^https?:\/\//, '').replace(/\/$/, '') === 'localhost:5174')
}

// ── a later partial push must not drop url / port ───────────────────────────
{
  const ready = mergeWorkspaceMirror(
    { status: 'starting', port: 5173 },
    { status: 'ready', port: 5174, url: 'http://localhost:5174/' },
  )
  const touched = mergeWorkspaceMirror(ready, { status: 'ready' })
  check('undefined fields leave port untouched', touched.port === 5174)
  check('undefined fields leave url untouched', touched.url === 'http://localhost:5174/')
  const restarted = mergeWorkspaceMirror(touched, { status: 'starting' })
  check('a restart push keeps the last known port', restarted.port === 5174)
}

// ── default + tabId ─────────────────────────────────────────────────────────
{
  const bare = mergeWorkspaceMirror(undefined, {})
  check('no prior and no patch defaults to starting', bare.status === 'starting')
  const withTab = mergeWorkspaceMirror(undefined, { status: 'ready', tabId: 'tab-1' })
  check('tabId is carried', withTab.tabId === 'tab-1')
  const noTab = mergeWorkspaceMirror(withTab, { status: 'ready' })
  check('absent tabId does not clear the prior one', noTab.tabId === 'tab-1')
}

// ── negative control: the merge must not be a no-op passthrough ─────────────
{
  const merged = mergeWorkspaceMirror({ status: 'starting', port: 5173 }, { status: 'ready', port: 5174 })
  check('negative: merge is not the prior object unchanged', merged.port !== 5173)
  check('negative: reported port is not swallowed', merged.port === 5174)
}

// ── idempotence: an unchanged merge returns the SAME reference ──────────────
// (negative control: reverting `mergeWorkspaceMirror` to always build a new object
//  turns every `=== prior` check below red.)
{
  const prior = mergeWorkspaceMirror(undefined, {
    status: 'ready',
    port: 5174,
    url: 'http://localhost:5174/',
    tabId: 'tab-1',
  })
  check(
    'merge: identical full patch returns the prior reference',
    mergeWorkspaceMirror(prior, { status: 'ready', port: 5174, url: 'http://localhost:5174/', tabId: 'tab-1' }) === prior,
  )
  check('merge: empty patch returns the prior reference', mergeWorkspaceMirror(prior, {}) === prior)
  check('merge: partial no-op patch returns the prior reference', mergeWorkspaceMirror(prior, { status: 'ready' }) === prior)
  check('merge: a real change is a NEW object', mergeWorkspaceMirror(prior, { status: 'starting' }) !== prior)
}

// ── pure slice reducer: identical input → at most one state object change ────
{
  const action = { root: '/proj', status: 'starting', tabId: 'tab-1' }
  const first = applyWorkspaceState(undefined, action)
  check('apply: first push creates the map', first !== undefined && first['/proj'].status === 'starting')

  // The storm shape: the SAME `starting` push delivered over and over.
  let cur = first
  let changes = 0
  for (let i = 0; i < 50; i++) {
    const next = applyWorkspaceState(cur, action)
    if (next !== cur) changes++
    cur = next
  }
  check('apply: 50 identical dispatches cause 0 further map changes', changes === 0)
  check('apply: the map reference is stable across identical dispatches', cur === first)

  const readyAction = { root: '/proj', status: 'ready', port: 5174, url: 'http://localhost:5174/' }
  const ready = applyWorkspaceState(cur, readyAction)
  check('apply: a status change is applied exactly once', ready !== cur && ready['/proj'].status === 'ready')
  check('apply: re-applying the same ready push is a no-op', applyWorkspaceState(ready, readyAction) === ready)
  check(
    'apply: an early starting push does not wipe the reported url',
    applyWorkspaceState(ready, { root: '/proj', status: 'starting' })['/proj'].url === 'http://localhost:5174/',
  )
  check('apply: unknown root with no status returns the same map', applyWorkspaceState(ready, { root: '/other' }) === ready)
}

// ── source guard: the SessionContext reducer must take the idempotent path ───
{
  const sc = readFileSync(join(here, 'SessionContext.tsx'), 'utf8')
  check('SessionContext imports applyWorkspaceState', sc.includes('applyWorkspaceState'))
  check(
    'ui/updateWorkspaceState returns the SAME state when unchanged',
    /const unchanged = sessions\.every\(/.test(sc) && /return unchanged \? state : \{ \.\.\.state, sessions \}/.test(sc),
  )
}

console.log(`\nworkspaceMirror.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`workspaceMirror.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('workspaceMirror.selfcheck: ALL PASSED')
